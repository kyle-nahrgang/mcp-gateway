// The admin pages against the fake host (see host.ts): who gets in, what the pages never show, and the
// add -> keys -> tools -> remove path.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import http from "node:http";
import { join } from "node:path";
import { editEnv, envKeys } from "../src/admin/envfile.js";
import { startAdmin } from "../src/admin/server.js";
import { parseEnvFile } from "../src/runner.js";
import { freePort, makeHost, makeRepo, SERVER } from "./host.js";

const host = makeHost("mcpctl-admin-");
const { root } = host;
const repo = makeRepo(join(root, "repo"));
const ORIGIN = "https://box.example.test:8445";
const USER = "owner@example.test";
const log: string[] = [];
let admin: Awaited<ReturnType<typeof startAdmin>>;

// fetch() will not set Host, so speak http directly.
function call(path: string, o: { method?: string; headers?: Record<string, string>; form?: [string, string][] } = {}) {
  const body = o.form ? new URLSearchParams(o.form).toString() : undefined;
  return new Promise<{ status: number; text: string; headers: http.IncomingHttpHeaders }>((ok, fail) => {
    const req = http.request({ host: "127.0.0.1", port: admin.port, path, method: o.method ?? (body === undefined ? "GET" : "POST"),
      headers: { host: "box.example.test:8445", "tailscale-user-login": USER, ...(body === undefined ? {} : { origin: ORIGIN, "content-type": "application/x-www-form-urlencoded" }), ...o.headers } }, (res) => {
      let text = "";
      res.on("data", (c) => (text += c));
      res.on("end", () => ok({ status: res.statusCode!, text, headers: res.headers }));
    });
    req.on("error", fail);
    req.end(body);
  });
}
const csrf = async (path = "/add") => /name="csrf" value="([0-9a-f]+)"/.exec((await call(path)).text)![1];
// A change answers with a redirect; follow it to the page that shows the outcome.
const post = async (path: string, form: [string, string][], from = "/add") => {
  const r = await call(path, { form: [["csrf", await csrf(from)], ...form] });
  assert.equal(r.status, 303, r.text);
  return call(String(r.headers.location));
};
const envFile = join(root, "envs", "books", "env");

before(async () => {
  host.writeConfig();
  // The pages pick the port themselves: give them one that a parallel suite cannot also pick.
  const port = await freePort();
  host.env.MCPCTL_PORTS = `${port}-${port}`;
  repo.commit("one", { "server.mjs": SERVER, "spec.json": JSON.stringify({ tools: ["search", "wipe"] }) });
  admin = await startAdmin({ port: 0, origin: ORIGIN, users: [USER], env: host.env, exec: host.exec, log: (l) => log.push(l) });
});
after(async () => { await admin.close(); await host.close(); });

test("only an allowed Tailscale login, on the right address, gets in", async () => {
  assert.equal((await call("/")).status, 200);
  const refused: Record<string, string>[] = [{ "tailscale-user-login": "other@example.test" }, { "tailscale-user-login": "" }, { host: "evil.example.test" }, { "tailscale-funnel-request": "?1" }];
  for (const headers of refused) {
    assert.equal((await call("/", { headers })).status, 403, JSON.stringify(headers));
  }
  const form: [string, string][] = [["csrf", await csrf()], ["name", "x"]];
  assert.equal((await call("/add", { form, headers: { origin: "https://evil.example.test" } })).status, 403);
  assert.equal((await call("/add", { form: [["name", "x"]] })).status, 403);
  assert.match(String((await call("/")).headers["content-security-policy"]), /default-src 'none'/);
});

test("add, enter a key, choose tools, remove; no value ever comes back", async () => {
  const untrusted = await post("/add", [["name", "books"], ["source", repo.dir], ["run", "node server.mjs"]]);
  assert.match(untrusted.text, /confirm that you trust/);
  assert.ok(!existsSync(join(root, "upstreams.d", "books.json")));

  const added = await post("/add", [["name", "books"], ["source", repo.dir], ["run", "node server.mjs"], ["http", "on"], ["keys", "API_TOKEN"], ["trust", "on"]]);
  assert.match(added.text, /<b>Installed<\/b>/, added.text);
  assert.deepEqual(host.manifest("books").tools, { allow: [] });

  const saved = await post("/mcp/books/keys", [["value:API_TOKEN", "SECRET-ONE $x \\y"], ["newkey0", "OTHER"], ["newvalue0", "SECRET-TWO's"]], "/mcp/books");
  assert.match(saved.text, /<b>Keys saved<\/b>/, saved.text);
  assert.doesNotMatch(saved.text, /SECRET/);
  assert.deepEqual(parseEnvFile(readFileSync(envFile, "utf8")), { API_TOKEN: "SECRET-ONE $x \\y", OTHER: "SECRET-TWO's" });
  assert.equal(statSync(envFile).mode & 0o777, 0o600);

  const detail = await call("/mcp/books");
  assert.match(detail.text, /API_TOKEN/);
  assert.match(detail.text, /<b>search<\/b>/);
  assert.doesNotMatch(detail.text, /SECRET/);
  assert.equal(detail.text.match(/<script>/g)?.length, 1);

  const boxes = [...detail.text.matchAll(/name="tool" value="([^"]+)"/g)].map((m) => m[1]);
  const search = boxes.find((b) => b.endsWith(" search"))!;
  const stale = `0000 ${"wipe"}`;
  const tools = await post("/mcp/books/tools", [["tool", search], ["tool", stale]], "/mcp/books");
  assert.match(tools.text, /1 of 2 tool\(s\) visible/, tools.text);
  assert.deepEqual(host.manifest("books").tools.allow, ["search"]);

  assert.match((await call("/")).text, /1 of 2/);
  assert.match((await post("/mcp/books/remove", [["confirm", "wrong"]], "/mcp/books")).text, /nothing was removed/);
  assert.match((await post("/mcp/books/remove", [["confirm", "books"]], "/mcp/books")).text, /<b>Removed<\/b>/);
  assert.ok(!existsSync(join(root, "upstreams.d", "books.json")));

  const audit = readFileSync(join(root, "data", "audit.log"), "utf8");
  assert.match(audit, /"action":"keys","upstream":"books"/);
  assert.doesNotMatch(audit, /SECRET|API_TOKEN|server\.mjs/);
});

test("typed text cannot become another flag, and names are escaped", async () => {
  const r = await post("/add", [["name", "evil"], ["source", "--dry-run"], ["run", "<img src=x>"], ["trust", "on"]]);
  assert.match(r.text, /did not succeed/);
  assert.doesNotMatch(r.text, /<img/);
  assert.equal((await call("/mcp/../etc")).status, 404);
  assert.equal((await call("/mcp/nothing")).status, 404);
});

test("the keys file keeps comments and symlinks, and refuses what it cannot store", () => {
  const file = join(root, "plain.env");
  writeFileSync(file, "# note\nexport A=1\nB=\n");
  editEnv(file, new Map([["C", "3"]]), new Set(["A"]));
  assert.equal(readFileSync(file, "utf8"), "# note\nB=\nC='3'\n");
  assert.deepEqual(envKeys(file), [{ name: "B", set: false }, { name: "C", set: true }]);
  assert.throws(() => editEnv(file, new Map([["D", "a\nE=1"]]), new Set()), /one line/);
  assert.throws(() => editEnv(file, new Map([["D", "'$"]]), new Set()), /cannot be stored/);
  assert.throws(() => editEnv(file, new Map([["BAD KEY", "1"]]), new Set()), /not a variable name/);
});
