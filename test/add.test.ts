// add / list / remove against a fake MCP repository. systemctl, npm and claude are fakes; every directory is a
// temporary one. The fake systemctl runs the generated ExecStart line, so the unit's command is really exercised.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { parseManifest, upstreamToolAllowed } from "../src/config.js";
import { createContext, updateManifest } from "../src/mcpctl/lib.js";
import { renderUnit, splitCommand, gitSource, npmSource } from "../src/mcpctl/service.js";
import { isLoopbackAddress, realExec, type Exec } from "../src/mcpctl/system.js";
import { Store } from "../src/store.js";
import * as add from "../src/mcpctl/commands/add.js";
import * as list from "../src/mcpctl/commands/list.js";
import * as remove from "../src/mcpctl/commands/remove.js";

const BASE = 20_000 + (process.pid % 300) * 20;
const PUBLIC = "http://127.0.0.1:1";
let root: string, repo: string, httpRepo: string, env: NodeJS.ProcessEnv, mdir: string, config: string, blocker: Server;
const calls: string[][] = [];
const running = new Map<string, ChildProcess>();
let output: string[] = [];
let listenLoose = false;

const unitDir = () => join(root, "units");
const procHeader = "  sl  local_address rem_address   st\n";

/** The words of an ExecStart or Environment line, unescaped the way systemd does it. */
const words = (line: string, exec: boolean) => [...line.matchAll(/"((?:\\.|[^"\\])*)"|(\S+)/g)].map((m) => {
  const w = m[1] !== undefined ? m[1].replace(/\\(.)/g, "$1") : m[2];
  return (exec ? w.replaceAll("$$", () => "$") : w).replaceAll("%%", "%");
});

async function stop(unit: string) {
  const child = running.get(unit);
  running.delete(unit);
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const gone = new Promise((r) => child.once("exit", r));
  child.kill("SIGTERM");
  await gone;
}

const fakeSystemctl = async (args: string[]) => {
  const [, verb, ...rest] = args;
  const unit = rest.at(-1)!;
  const ok = { code: 0, stdout: "", stderr: "" };
  if (verb === "is-active") {
    const c = running.get(unit);
    return c && c.exitCode === null ? { ...ok, stdout: "active\n" } : { ...ok, code: 3, stdout: c ? "failed\n" : "inactive\n" };
  }
  if (verb === "disable") await stop(unit);
  if (verb === "restart") {
    await stop(unit);
    const lines = readFileSync(join(unitDir(), unit), "utf8").split("\n");
    const get = (k: string) => lines.find((l) => l.startsWith(`${k}=`))?.slice(k.length + 1);
    const [cmd, ...argv] = words(get("ExecStart")!, true);
    const extra = Object.fromEntries(words(get("Environment") ?? "", false).map((p) => p.split("=")));
    const child = spawn(cmd, argv, { cwd: get("WorkingDirectory"), env: { PATH: process.env.PATH, ...extra }, stdio: "ignore" });
    running.set(unit, child);
    if (listenLoose) {
      const port = Number(/--port" "(\d+)"/.exec(get("ExecStart")!)?.[1] ?? extra.PORT);
      writeFileSync(join(root, "proc", "tcp"), `${procHeader}   0: 00000000:${port.toString(16).toUpperCase().padStart(4, "0")} 00000000:0000 0A\n`);
    }
  }
  return ok;
};

const exec: Exec = async (cmd, args, opts) => {
  calls.push([cmd, ...args]);
  if (cmd === "systemctl") return fakeSystemctl(args);
  if (cmd === "claude") return { code: 0, stdout: "", stderr: "" };
  if (cmd === "npm") {
    // `npm install --prefix DIR ... -- pkg`: lay down the package and its program
    const dir = args[args.indexOf("--prefix") + 1], pkg = args.at(-1)!.replace(/@[^@/]*$/, "");
    mkdirSync(join(dir, "node_modules", pkg), { recursive: true });
    mkdirSync(join(dir, "node_modules", ".bin"), { recursive: true });
    writeFileSync(join(dir, "node_modules", pkg, "package.json"), JSON.stringify({ version: "1.2.3" }));
    writeFileSync(join(dir, "node_modules", ".bin", "fake-http"), `#!/usr/bin/env node\nimport(${JSON.stringify(pathToFileURL(join(httpRepo, "http.mjs")).href)});\n`);
    chmodSync(join(dir, "node_modules", ".bin", "fake-http"), 0o755);
    return { code: 0, stdout: "", stderr: "" };
  }
  if (cmd === "git" || cmd === "node") return realExec(cmd, args, { ...opts, capture: true });
  throw new Error(`the test does not allow running ${cmd}`);
};

const ctx = (extra: NodeJS.ProcessEnv = {}) => createContext({ ...env, ...extra }, (l) => output.push(l), exec);
const mcpctl = async (command: { run: typeof add.run }, args: string[], extra: NodeJS.ProcessEnv = {}) => {
  output = [];
  await command.run(args, ctx(extra));
  return output.join("\n");
};
const manifest = (name: string) => JSON.parse(readFileSync(join(mdir, `${name}.json`), "utf8"));
const parsed = (name: string) => parseManifest(`${name}.json`, readFileSync(join(mdir, `${name}.json`), "utf8")).upstream;
const git = (...args: string[]) => execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@example.test", ...args], { stdio: "pipe" });
const stdioServer = (tools: string[]) => {
  const sdk = (f: string) => JSON.stringify(pathToFileURL(join(process.cwd(), "node_modules/@modelcontextprotocol/sdk/dist/esm/server", f)).href);
  return `import { McpServer } from ${sdk("mcp.js")};
import { StdioServerTransport } from ${sdk("stdio.js")};
const s = new McpServer({ name: "fake", version: "1" });
for (const n of ${JSON.stringify(tools)}) s.registerTool(n, { description: n }, async () => ({ content: [] }));
await s.connect(new StdioServerTransport());
`;
};
const snapshotDir = () => ["apps", "units", "envs", "upstreams.d"].flatMap((d) => (existsSync(join(root, d)) ? readdirSync(join(root, d)).map((f) => `${d}/${f}`) : []));
const gitAdd = (name: string, ...more: string[]) => [name, "--git", repo, "--run", "node server.mjs", ...more];

before(async () => {
  root = mkdtempSync(join(tmpdir(), "mcpctl-add-"));
  mdir = join(root, "upstreams.d"); mkdirSync(mdir);
  mkdirSync(join(root, "proc"));
  writeFileSync(join(root, "proc", "tcp"), procHeader);
  config = join(root, "config.json");
  writeFileSync(config, JSON.stringify({ publicUrl: PUBLIC, port: BASE, dataDir: join(root, "data"), google: { clientId: "gid", clientSecret: "not-a-secret" }, allowedEmails: ["a@example.test"], upstreams: { inline: { url: `http://127.0.0.1:${BASE + 1}/mcp` } } }));
  env = {
    GATEWAY_CONFIG: config, HOME: join(root, "home"), MCPCTL_APPS_DIR: join(root, "apps"), MCPCTL_UNIT_DIR: unitDir(), MCPCTL_ENV_DIR: join(root, "envs"),
    MCPCTL_PROC_NET: join(root, "proc"), MCPCTL_PORTS: `${BASE}-${BASE + 19}`, MCPCTL_START_TIMEOUT_MS: "15000", PATH: process.env.PATH,
  };
  repo = join(root, "repo"); mkdirSync(repo);
  writeFileSync(join(repo, "server.mjs"), stdioServer(["search", "wipe"]));
  git("init", "-q", "-b", "main"); git("add", "."); git("commit", "-qm", "one");
  httpRepo = join(root, "httprepo"); mkdirSync(httpRepo);
  writeFileSync(join(httpRepo, "http.mjs"), `import http from "node:http";
http.createServer((req, res) => {
  if (req.method !== "POST") return void res.writeHead(405).end();
  let b = ""; req.on("data", (c) => (b += c)); req.on("end", () => {
    const m = JSON.parse(b);
    if (m.id === undefined) return void res.writeHead(202).end();
    const result = m.method === "initialize" ? { protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "h", version: "1" } } : { tools: [{ name: "ping", inputSchema: { type: "object" } }] };
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: m.id, result }));
  });
}).listen(Number(process.env.PORT), process.env.HOST);
`);
  // BASE is the gateway's port, BASE+1 an inline upstream, BASE+2 a manifest and BASE+3 something already listening.
  writeFileSync(join(mdir, "hand.json"), JSON.stringify({ url: `http://127.0.0.1:${BASE + 2}/mcp` }));
  blocker = createServer();
  await new Promise<void>((r) => blocker.listen(BASE + 3, "127.0.0.1", r));
});
after(async () => {
  for (const unit of [...running.keys()]) await stop(unit);
  blocker.close();
});

test("commands are split without a shell; unsafe values are refused", () => {
  assert.deepEqual(splitCommand(`node  "a b.js" --x='$HOME;rm' ""`), ["node", "a b.js", "--x=$HOME;rm", ""]);
  for (const bad of ["node a\nb", "", "-x y", "A=1 node", "a ; b", "node 'open"]) assert.throws(() => splitCommand(bad), Error, bad);
  for (const bad of ["-upload-pack=x", "ext::sh -c id", "https://user:tok@example.test/r.git", "https://token@example.test/r.git", "relative/path", "https://x.test/r\n.git"]) assert.throws(() => gitSource(bad), Error, bad);
  assert.throws(() => gitSource("/a/b", "--upload-pack=x"));
  for (const bad of ["-g", "../x", "https://example.test/x.tgz", "a b", "file:../x"]) assert.throws(() => npmSource(bad), Error, bad);
  assert.equal((npmSource("@scope/pkg@^1.2.0") as { pkg: string }).pkg, "@scope/pkg");
  assert.ok(["0100007F", "00000000000000000000000001000000", "0000000000000000FFFF00000100007F"].every(isLoopbackAddress));
  assert.ok(!["00000000", "0".repeat(32), "0101A8C0"].some(isLoopbackAddress));
});

test("the unit is hardened and quotes what systemd would expand", () => {
  const service = { name: "a", dir: "/srv/100% a", port: 8101, argv: ["node", 's "x" $HOME %h \\', "--p={port}"], http: false, envFile: "/e/env", claude: false };
  const text = renderUnit(service);
  for (const line of ["NoNewPrivileges=true", "PrivateTmp=true", "ProtectSystem=strict", "ProtectHome=read-only", "Restart=on-failure", "WorkingDirectory=/srv/100%% a"]) assert.ok(text.split("\n").includes(line), line);
  assert.ok(text.includes('"s \\"x\\" $$HOME %%h \\\\" "--p=8101"'), text);
  for (const bad of [{ argv: ["node", "a\nExecStartPre=/bin/id"] }, { envFile: "/e/env\nX=1" }, { dir: "/srv/*" }, { name: "../a" }]) assert.throws(() => renderUnit({ ...service, ...bad }));
});

test("dry run prints the plan and neither writes nor runs anything", async () => {
  const before = snapshotDir();
  calls.length = 0;
  const out = await mcpctl(add, gitAdd("books", "--claude", "--env-key", "TOKEN", "--dry-run"));
  assert.match(out, /Dry run for 'books' \(new\)/);
  assert.match(out, new RegExp(`"url": "http://127.0.0.1:${BASE + 4}/mcp"`));
  assert.match(out, /"allow": \[\]/);
  assert.match(out, /ProtectSystem=strict/);
  assert.deepEqual(calls, []);
  assert.deepEqual(snapshotDir(), before);
});

test("add installs from git, picks a free unclaimed port, and exposes nothing", async () => {
  calls.length = 0;
  const out = await mcpctl(add, gitAdd("books", "--env-key", "TOKEN", "--env-key", "OTHER", "--title", "Books"));
  const m = manifest("books");
  assert.equal(m.port, BASE + 4, "skips the gateway, the inline upstream, a manifest and a busy port");
  assert.deepEqual([m.url, m.unit, m.source, m.run, m.title], [`http://127.0.0.1:${BASE + 4}/mcp`, "mcp-up-books.service", `git:${repo}`, "node server.mjs", "Books"]);
  assert.deepEqual(m.tools, { allow: [] });
  assert.deepEqual(Object.keys(m.snapshot), ["search", "wipe"]);
  for (const tool of ["search", "wipe", "added_later", ""]) assert.equal(upstreamToolAllowed(parsed("books"), tool), false, "the gateway's own policy hides it");
  assert.equal(statSync(m.envFile).mode & 0o777, 0o600);
  assert.equal(m.envFile, join(root, "envs", "books", "env"));
  assert.match(readFileSync(m.envFile, "utf8"), /^TOKEN=\nOTHER=\n/m);
  assert.match(out, /Fill in: TOKEN, OTHER/);
  assert.match(out, /0 of 2 tool\(s\) visible/);
  assert.match(out, new RegExp(`Connector URL for claude.ai: ${PUBLIC}/books/mcp`));
  assert.match(out, /claude mcp add -s user/);
  assert.ok(!calls.some((c) => c[0] === "claude"), "Claude Code is only touched with --claude");
  assert.deepEqual(calls.filter((c) => c[0] === "systemctl").map((c) => c[2]).filter((v) => v !== "is-active"), ["daemon-reload", "enable", "restart"]);
  assert.ok(calls.filter((c) => c[0] === "systemctl").every((c) => c[1] === "--user"));
});

test("adding the same name again updates it: same port, same policy, new tools hidden", async () => {
  updateManifest(join(mdir, "books.json"), (m) => { m.tools = { allow: ["search"] }; });
  writeFileSync(join(root, "envs", "books", "env"), "TOKEN=filled\n");
  writeFileSync(join(repo, "server.mjs"), stdioServer(["search", "wipe", "brand_new"]));
  git("commit", "-qam", "two");
  const out = await mcpctl(add, ["books"]);
  assert.match(out, /Updated 'books'/);
  assert.match(out, /\+ brand_new \(hidden\)/);
  assert.equal(manifest("books").port, BASE + 4);
  assert.deepEqual(manifest("books").tools, { allow: ["search"] });
  assert.equal(readFileSync(join(root, "envs", "books", "env"), "utf8"), "TOKEN=filled\n");
  assert.deepEqual(readdirSync(mdir).sort(), ["books.json", "hand.json"]);
  await assert.rejects(mcpctl(add, ["books", "--git", join(root, "elsewhere")]), /remove books/);
});

test("bad names and other people's upstreams are refused with nothing written", async () => {
  const before = snapshotDir();
  calls.length = 0;
  for (const name of ["../x", "a b", "A", "x/y", "-x", "mcp-gateway", "x".repeat(40)]) await assert.rejects(mcpctl(add, ["--git", repo, "--run", "node s", "--", name]), /not a usable name|reserved/, name);
  await assert.rejects(mcpctl(add, gitAdd("inline")), /defined in config\.json/);
  await assert.rejects(mcpctl(add, gitAdd("hand")), /not created by mcpctl add/);
  await assert.rejects(mcpctl(add, ["x", "--git", repo]), /give --run/);
  await assert.rejects(mcpctl(add, ["x", "--run", "node s"]), /--git or --npm/);
  await assert.rejects(mcpctl(add, gitAdd("x", "--env-file", "/tmp/a\nb")), /newlines/);
  await assert.rejects(mcpctl(add, gitAdd("x", "--title", "a\nb")), /newlines/);
  await assert.rejects(mcpctl(add, gitAdd("x", "--env-key", "TOKEN=abc")), /not a variable name/);
  assert.deepEqual(calls, []);
  assert.deepEqual(snapshotDir(), before);
});

test("a failed install leaves nothing behind", async () => {
  const before = snapshotDir();
  await assert.rejects(mcpctl(add, gitAdd("broken", "--install", 'node -e "process.exit(3)"')), /exit code 3/);
  assert.deepEqual(snapshotDir(), before);
  await assert.rejects(mcpctl(add, gitAdd("late", "--env-file", join(root, "late.env")), { MCPCTL_PORTS: `${BASE}-${BASE + 2}` }), /no free port/);
  assert.deepEqual(snapshotDir(), before, "a failure after the install cleans up too");
});

test("a server that never answers is reported; it stays unexposed and can be removed", async () => {
  await assert.rejects(mcpctl(add, ["dead", "--git", repo, "--run", "node missing.mjs"], { MCPCTL_START_TIMEOUT_MS: "1000" }), /did not answer initialize/);
  assert.deepEqual(manifest("dead").tools, { allow: [] });
  await mcpctl(remove, ["dead"]);
  assert.ok(!existsSync(join(mdir, "dead.json")) && !existsSync(join(root, "apps", "dead")));
});

test("a server that listens beyond loopback is stopped and not added", async () => {
  const before = snapshotDir().filter((f) => !f.startsWith("envs/"));
  listenLoose = true;
  try { await assert.rejects(mcpctl(add, gitAdd("loose")), /beyond loopback.*not added/s); }
  finally { listenLoose = false; writeFileSync(join(root, "proc", "tcp"), procHeader); }
  assert.deepEqual(snapshotDir().filter((f) => !f.startsWith("envs/")), before);
  assert.ok(!running.has("mcp-up-loose.service"));
});

test("an npm package with its own HTTP server, registered with Claude Code", async () => {
  calls.length = 0;
  const out = await mcpctl(add, ["web", "--npm", "fake-pkg@1", "--run", "fake-http", "--http", "--claude"]);
  const m = manifest("web");
  assert.deepEqual([m.source, m.http, m.tools], ["npm:fake-pkg@1", true, { allow: [] }]);
  const unit = readFileSync(join(unitDir(), "mcp-up-web.service"), "utf8");
  assert.ok(unit.includes(`Environment="PORT=${m.port}" "HOST=127.0.0.1"`));
  assert.ok(unit.includes(`ExecStart=/usr/bin/env "${join(root, "apps", "web", "node_modules", ".bin", "fake-http")}"`));
  assert.ok(!unit.includes("runner-cli"));
  assert.deepEqual(calls.find((c) => c[0] === "claude"), ["claude", "mcp", "add", "-s", "user", "--transport", "http", "web", `http://127.0.0.1:${m.port}/mcp`]);
  assert.match(out, /0 of 1 tool\(s\) visible/);
});

test("list shows port, state, version and tool counts, and does not echo a broken manifest", async () => {
  writeFileSync(join(mdir, "bad.json"), '{"headers":{"x":"HEADER-VALUE" oops');
  const out = await mcpctl(list, []);
  assert.match(out, new RegExp(`books +${BASE + 4} +active +[0-9a-f]{7,} +1/3 +git:`));
  assert.match(out, /web +\d+ +active +1\.2\.3 +0\/1 +npm:fake-pkg@1/);
  assert.match(out, /inline +\d+ +- +- +all\/\? +config\.json/);
  assert.match(out, /INVALID bad: bad\.json: not valid JSON/);
  assert.ok(!out.includes("HEADER-VALUE"));
});

test("remove unpublishes, revokes sign-ins and keeps the env file unless asked", async () => {
  const store = new Store(join(root, "data"));
  const token = (t: string, name: string) => store.putToken(t, { kind: "refresh", clientId: "c", scopes: [], resource: `${PUBLIC}/${name}/mcp`, email: "a@example.test", expiresAt: 4e9 });
  token("one", "books"); token("two", "web");
  const envFile = manifest("books").envFile;

  const before = snapshotDir();
  assert.match(await mcpctl(remove, ["books", "--dry-run"]), /Nothing was changed/);
  assert.deepEqual(snapshotDir(), before);
  assert.ok(store.getToken("one", "refresh"));

  calls.length = 0;
  assert.match(await mcpctl(remove, ["books"]), /Kept /);
  assert.equal(store.getToken("one", "refresh"), undefined);
  assert.ok(store.getToken("two", "refresh"), "other upstreams keep their sign-ins");
  assert.ok(existsSync(envFile));
  assert.ok(!existsSync(join(mdir, "books.json")) && !existsSync(join(unitDir(), "mcp-up-books.service")) && !existsSync(join(root, "apps", "books")));
  assert.ok(calls.some((c) => c.join(" ") === "systemctl --user disable --now mcp-up-books.service"));
  assert.ok(!calls.some((c) => c[0] === "claude"));

  calls.length = 0;
  const webEnv = manifest("web").envFile;
  await mcpctl(remove, ["web", "--delete-env"]);
  assert.ok(!existsSync(webEnv));
  assert.deepEqual(calls.find((c) => c[0] === "claude"), ["claude", "mcp", "remove", "-s", "user", "web"]);
  store.db.close();

  await assert.rejects(mcpctl(remove, ["hand"]), /not created by mcpctl add/);
  await assert.rejects(mcpctl(remove, ["inline"]), /config\.json/);
  await assert.rejects(mcpctl(remove, ["nothing"]), /no upstream/);
  assert.ok(existsSync(join(mdir, "hand.json")));
});
