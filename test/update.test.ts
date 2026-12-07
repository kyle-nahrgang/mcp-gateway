// update / outdated / rollback against local git repositories and a fake registry (see host.ts).
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseManifest, upstreamToolAllowed } from "../src/config.js";
import { updateManifest } from "../src/mcpctl/lib.js";
import * as add from "../src/mcpctl/commands/add.js";
import * as outdated from "../src/mcpctl/commands/outdated.js";
import * as remove from "../src/mcpctl/commands/remove.js";
import * as rollback from "../src/mcpctl/commands/rollback.js";
import * as update from "../src/mcpctl/commands/update.js";
import { freePort, makeHost, makeRepo, SERVER } from "./host.js";

const host = makeHost("mcpctl-update-");
const { root, calls, mcpctl, manifest } = host;
const repo = makeRepo(join(root, "repo"));
const app = join(root, "apps", "books");
const spec = (version: string, more: object = {}) => ({ "spec.json": JSON.stringify({ version, tools: ["search", "wipe"], ...more }) });
// The install step comes from the manifest. It logs which version it built, and a bad one leaves a mess behind.
const BUILD = `import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
const spec = JSON.parse(readFileSync("spec.json", "utf8"));
appendFileSync("../../build.log", spec.version + "\\n");
if (spec.failInstall) { writeFileSync("data.txt", "scribbled"); writeFileSync("junk.out", "x"); process.exit(3); }
`;
const head = () => readHead(app);
function readHead(dir: string): string {
  const at = readFileSync(join(dir, ".git", "HEAD"), "utf8").trim();
  return at.startsWith("ref: ") ? readFileSync(join(dir, ".git", at.slice(5)), "utf8").trim() : at;
}
const built = () => readFileSync(join(root, "build.log"), "utf8").trim().split("\n");
const state = (name = "books") => JSON.parse(readFileSync(join(root, "apps", ".mcpctl", `${name}.json`), "utf8"));
const restarts = () => calls.filter((c) => c[0] === "systemctl" && c[2] === "restart").length;
const manifestBytes = () => readdirSync(join(root, "upstreams.d")).sort().map((f) => readFileSync(join(root, "upstreams.d", f), "utf8"));
const active = (name: string) => host.running.get(`mcp-up-${name}.service`)?.exitCode === null;
let v1: string;

before(async () => {
  host.writeConfig({ port: await freePort(), upstreams: { inline: { url: "http://127.0.0.1:9/mcp" } } });
  writeFileSync(join(root, "upstreams.d", "hand.json"), JSON.stringify({ url: "http://127.0.0.1:9/mcp" }));
  v1 = repo.commit("one", { "server.mjs": SERVER, "build.mjs": BUILD, "data.txt": "original", ".gitignore": "ignored.txt\n", ...spec("v1") });
  await mcpctl(add, ["books", "--git", repo.dir, "--run", "node server.mjs", "--http", "--install", "node build.mjs", "--port", String(await freePort())]);
  updateManifest(join(root, "upstreams.d", "books.json"), (m) => { m.tools = { allow: ["search"] }; });
  appendFileSync(join(root, "envs", "books", "env"), "TOKEN=filled\n");
});
after(() => host.close());

test("outdated compares with the remote and changes nothing; others are unmanaged", async () => {
  assert.match(await mcpctl(outdated, []), /books: up to date at [0-9a-f]{7}\nhand: unmanaged \(.*\)\ninline: unmanaged \(defined in config\.json\)/);
  const next = repo.commit("two: faster search", spec("v2"));
  calls.length = 0;
  assert.match(await mcpctl(outdated, ["books"]), new RegExp(`OUTDATED ${v1.slice(0, 7)} -> ${next.slice(0, 7)}`));
  assert.equal(head(), v1);
  assert.ok(calls.every((c) => c[0] === "git" && !c.includes("fetch") && !c.includes("checkout")));
});

test("dry run shows the plan and neither writes nor restarts", async () => {
  const before = manifestBytes();
  calls.length = 0;
  const out = await mcpctl(update, ["books", "--dry-run"]);
  assert.match(out, /Dry run: would update 'books'/);
  assert.match(out, /run: node build\.mjs/);
  assert.match(out, /systemctl --user restart mcp-up-books\.service/);
  assert.ok(calls.every((c) => c[0] === "git" && !c.includes("fetch") && !c.includes("checkout")));
  assert.deepEqual(manifestBytes(), before);
  assert.ok(!existsSync(join(root, "apps", ".mcpctl", "books.json")));
});

test("a dirty clone is refused", async () => {
  for (const [file, text] of [["data.txt", "my edit"], ["notes.txt", "mine"]]) {
    writeFileSync(join(app, file), text);
    calls.length = 0;
    await assert.rejects(mcpctl(update, ["books"]), new RegExp(`local changes.*${file}`));
    assert.equal(readFileSync(join(app, file), "utf8"), text);
    assert.equal(head(), v1);
    assert.equal(restarts(), 0);
    if (file === "data.txt") writeFileSync(join(app, file), "original"); else rmSync(join(app, file));
  }
  writeFileSync(join(app, "ignored.txt"), "kept");
});

test("an update moves forward, prints what changed and keeps policy and env file; rollback undoes it once", async () => {
  const out = await mcpctl(update, ["books"]);
  const v2 = head();
  assert.notEqual(v2, v1);
  assert.match(out, /books: updated [0-9a-f]{7} -> [0-9a-f]{7}/);
  assert.match(out, /two: faster search/);
  assert.match(out, /No change since the last snapshot/);
  assert.deepEqual(built().slice(-1), ["v2"]);
  assert.deepEqual(state(), { from: v1, to: v2 });
  assert.match(readFileSync(join(root, "envs", "books", "env"), "utf8"), /TOKEN=filled/);
  assert.match(await mcpctl(update, ["books"]), /up to date/);

  assert.match(await mcpctl(rollback, ["books", "--dry-run"]), /would roll 'books' back/);
  assert.equal(head(), v2);
  assert.match(await mcpctl(rollback, ["books"]), /rolled back to/);
  assert.equal(head(), v1);
  assert.deepEqual(built().slice(-1), ["v1"], "the old version is reinstalled");
  assert.ok(active("books"));
  await assert.rejects(mcpctl(rollback, ["books"]), /no update.*to undo/);
  await mcpctl(update, ["books"]);
});

test("new tools stay hidden and the allow list is untouched", async () => {
  repo.commit("three: delete everything", spec("v3", { tools: ["search", "wipe", "destroy"] }));
  const out = await mcpctl(update, ["books"]);
  assert.match(out, /\+ destroy \(hidden\)/);
  assert.deepEqual(manifest("books").tools, { allow: ["search"] });
  assert.ok(Object.hasOwn(manifest("books").snapshot, "destroy"));
  assert.equal(upstreamToolAllowed(parseManifest("books.json", JSON.stringify(manifest("books"))).upstream, "destroy"), false);
});

for (const [what, more, message] of [["fails to start", { broken: true }, /did not answer/], ["fails to install", { failInstall: true }, /exit code 3/]] as const) {
  test(`a version that ${what} is rolled back: old commit, reinstalled, running, clean`, async () => {
    const before = head(), previous = state(), snapshot = manifest("books").snapshot;
    const was = JSON.parse(readFileSync(join(app, "spec.json"), "utf8")).version;
    const bad = repo.commit(`bad: ${what}`, spec("bad", { ...more, tools: ["other"] }));
    await assert.rejects(mcpctl(update, ["books"]), (e: Error) => message.test(e.message) && /rolled back to/.test(e.message));
    assert.equal(head(), before);
    assert.deepEqual(built().slice(-2), ["bad", was], "the old version is reinstalled");
    assert.equal(readFileSync(join(app, "data.txt"), "utf8"), "original");
    assert.ok(!existsSync(join(app, "junk.out")));
    assert.equal(readFileSync(join(app, "ignored.txt"), "utf8"), "kept");
    assert.ok(active("books"));
    assert.deepEqual(manifest("books").snapshot, snapshot);
    assert.deepEqual(state(), { ...previous, skip: bad }, "the earlier update can still be undone");
    repo.commit("fixed", spec("fixed", { tools: ["search", "wipe", "destroy"] }));
    await mcpctl(update, ["books"]);
  });
}

test("a new version that listens beyond loopback is rolled back", async () => {
  const before = head();
  repo.commit("loose", spec("loose"));
  host.flags.loose = (dir) => JSON.parse(readFileSync(join(dir, "spec.json"), "utf8")).version === "loose";
  try { await assert.rejects(mcpctl(update, ["books"]), /beyond loopback.*rolled back/); }
  finally { host.flags.loose = () => false; }
  assert.equal(head(), before);
  assert.ok(active("books"));
});

test("unattended updates need --auto-ok and are held when the tools would change", async () => {
  repo.commit("same tools", spec("auto1", { tools: ["search", "wipe", "destroy"] }));
  const before = head();
  assert.match(await mcpctl(update, ["--all", "--auto"]), /books: skipped, not marked --auto-ok[\s\S]*inline: unmanaged/);
  assert.equal(head(), before);
  await mcpctl(update, ["books", "--auto-ok"]);
  assert.equal(manifest("books").autoOk, true);
  assert.match(await mcpctl(update, ["--all", "--auto"]), /books: updated/);
  const applied = head();

  const snapshot = manifest("books").snapshot;
  repo.commit("more tools", spec("auto2", { tools: ["search", "wipe", "destroy", "extra"] }));
  const out = await mcpctl(update, ["--all", "--auto"]);
  assert.match(out, /\+ extra \(hidden\)/);
  assert.match(out, /books: HELD at/);
  assert.equal(head(), applied);
  assert.deepEqual(manifest("books").snapshot, snapshot);
  calls.length = 0;
  assert.match(await mcpctl(update, ["--all", "--auto"]), /HELD, [0-9a-f]{7} was not kept before/);
  assert.equal(restarts(), 0);
  await mcpctl(update, ["books", "--no-auto-ok"]);
  assert.ok(!("autoOk" in manifest("books")));
});

test("only one change at a time; an unfinished one must be rolled back first", async () => {
  const dir = join(root, "apps", ".mcpctl");
  writeFileSync(join(dir, "books.lock"), String(process.pid));
  await assert.rejects(mcpctl(update, ["books"]), /another mcpctl/);
  writeFileSync(join(dir, "books.lock"), "999999999"); // a dead process
  const now = head();
  writeFileSync(join(dir, "books.json"), JSON.stringify({ from: now, to: "f".repeat(40), pending: true }));
  await assert.rejects(mcpctl(update, ["books"]), /did not finish; run mcpctl rollback books/);
  await mcpctl(rollback, ["books"]);
  assert.equal(head(), now);
  assert.ok(!existsSync(join(dir, "books.lock")));
});

test("an upstream that takes per-user credentials cannot be health checked, so it is not touched", async () => {
  const file = join(root, "upstreams.d", "books.json");
  updateManifest(file, (m) => { m.credentials = { title: "t", fields: [{ name: "user", label: "User" }] }; });
  const before = head();
  calls.length = 0;
  await assert.rejects(mcpctl(update, ["books"]), /per-user credentials/);
  assert.deepEqual(calls, []);
  assert.equal(head(), before);
  updateManifest(file, (m) => { delete m.credentials; });
});

test("upstreams mcpctl did not add are never changed", async () => {
  const config = readFileSync(join(root, "config.json"), "utf8"), before = manifestBytes();
  calls.length = 0;
  for (const [command, args] of [[update, ["inline"]], [update, ["hand"]], [rollback, ["inline"]], [update, ["hand", "--auto-ok"]]] as const) {
    await assert.rejects(mcpctl(command, [...args]), /unmanaged/);
  }
  assert.deepEqual(calls, []);
  assert.equal(readFileSync(join(root, "config.json"), "utf8"), config);
  assert.deepEqual(manifestBytes(), before);
});

test("a clone pointed at another remote is refused", async () => {
  const origin = (url: string) => execFileSync("git", ["-C", app, "config", "remote.origin.url", url]);
  origin(join(root, "elsewhere"));
  await assert.rejects(mcpctl(update, ["books"]), /another remote/);
  origin(repo.dir);
});

test("submodules follow the update and the rollback", async () => {
  const lib = makeRepo(join(root, "lib"));
  lib.commit("lib one", { "lib.txt": "lib1" });
  const main = makeRepo(join(root, "withsub"));
  main.commit("one", { "server.mjs": SERVER, ...spec("s1") });
  main.git("submodule", "add", "-q", lib.dir, "vendor");
  main.commit("add the library");
  await mcpctl(add, ["sub", "--git", main.dir, "--run", "node server.mjs", "--http", "--port", String(await freePort())]);
  const text = () => readFileSync(join(root, "apps", "sub", "vendor", "lib.txt"), "utf8");
  assert.equal(text(), "lib1");
  lib.commit("lib two", { "lib.txt": "lib2" });
  main.git("-C", "vendor", "pull", "-q");
  main.commit("bump the library");
  await mcpctl(update, ["sub"]);
  assert.equal(text(), "lib2");
  await mcpctl(rollback, ["sub"]);
  assert.equal(text(), "lib1");
  await mcpctl(remove, ["sub"]);
  assert.ok(!existsSync(join(root, "apps", ".mcpctl", "sub.json")));
});

test("an npm upstream: outdated, update, a broken release rolled back, rollback", async () => {
  await mcpctl(add, ["web", "--npm", "fake-pkg", "--run", "fake-http", "--http", "--port", String(await freePort())]);
  const installed = () => JSON.parse(readFileSync(join(root, "apps", "web", "node_modules", "fake-pkg", "package.json"), "utf8")).version;
  host.flags.npm.latest = "1.1.0";
  assert.match(await mcpctl(outdated, ["web"]), /OUTDATED 1\.0\.0 -> 1\.1\.0/);
  await mcpctl(update, ["web"]);
  assert.equal(installed(), "1.1.0");
  host.flags.npm.latest = "2.0.0";
  host.flags.npm.broken = ["2.0.0"];
  calls.length = 0;
  await assert.rejects(mcpctl(update, ["web"]), /rolled back to 1\.1\.0/);
  assert.equal(installed(), "1.1.0");
  assert.deepEqual(calls.filter((c) => c[0] === "npm" && c[1] === "install").map((c) => c.at(-1)), ["fake-pkg@2.0.0", "fake-pkg@1.1.0"]);
  assert.ok(active("web"));
  await mcpctl(rollback, ["web"]);
  assert.equal(installed(), "1.0.0");
});
