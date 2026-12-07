import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import { execFile } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseConfig, parseManifest, upstreamToolAllowed } from "../src/config.js";
import { diffSnapshots, hashTool, snapshotOf, type ToolInfo } from "../src/toolsnapshot.js";
import { refreshTools } from "../src/mcpctl/refresh.js";
import { createContext } from "../src/mcpctl/lib.js";
import { startRunner } from "../src/runner.js";

const CLI = fileURLToPath(new URL("../src/mcpctl.js", import.meta.url));
const tool = (name: string, extra: Partial<ToolInfo> = {}): ToolInfo => ({ name, description: `does ${name}`, inputSchema: { type: "object", properties: {} }, ...extra });
const readOnly = { annotations: { readOnlyHint: true } };

let upstream: http.Server, url: string, root: string, mdir: string, config: string;
let TOOLS: ToolInfo[] = [];
const seenHeaders: string[] = [];
const sessions: string[] = [];

before(async () => {
  upstream = http.createServer((req, res) => {
    if (req.url === "/moved") return void res.writeHead(307, { location: "/mcp" }).end();
    if (req.method === "DELETE") { sessions.push("closed"); return void res.writeHead(200).end(); }
    if (req.method !== "POST") return void res.writeHead(405).end();
    seenHeaders.push(String(req.headers["x-key"]));
    let b = ""; req.on("data", (c) => (b += c)); req.on("end", () => {
      const m = JSON.parse(b);
      if (m.id === undefined) return void res.writeHead(202).end();
      // two tools a page, so pagination is exercised
      const at = Number(m.params?.cursor ?? 0);
      const result = m.method === "initialize"
        ? { protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "fake", version: "1" } }
        : { tools: TOOLS.slice(at, at + 2), ...(at + 2 < TOOLS.length ? { nextCursor: String(at + 2) } : {}) };
      res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "s1" }).end(JSON.stringify({ jsonrpc: "2.0", id: m.id, result }));
    });
  });
  await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", r));
  url = `http://127.0.0.1:${(upstream.address() as net.AddressInfo).port}/mcp`;
  root = mkdtempSync(join(tmpdir(), "mcpctl-"));
  mdir = join(root, "upstreams.d"); mkdirSync(mdir);
  config = join(root, "config.json");
  writeFileSync(config, JSON.stringify({ publicUrl: "http://127.0.0.1:1", dataDir: join(root, "data"), google: { clientId: "gid", clientSecret: "SECRET-VALUE" }, allowedEmails: ["a@example.test"], upstreams: { inline: { url } } }));
});
after(() => upstream.close());

const file = (name: string) => join(mdir, `${name}.json`);
const write = (name: string, body: Record<string, unknown>) => writeFileSync(file(name), JSON.stringify({ url, ...body }));
const read = (name: string) => JSON.parse(readFileSync(file(name), "utf8"));
const parsed = (name: string) => parseManifest(`${name}.json`, readFileSync(file(name), "utf8")).upstream;
const visible = (name: string) => TOOLS.map((t) => t.name).filter((n) => upstreamToolAllowed(parsed(name), n));
const cli = (args: string[], cfg = config) => new Promise<{ code: number; out: string; err: string }>((resolve) => {
  execFile(process.execPath, [CLI, ...args], { env: { ...process.env, GATEWAY_CONFIG: cfg } }, (e, out, err) => resolve({ code: e ? Number(e.code) : 0, out, err }));
});
const ok = async (...args: string[]) => { const r = await cli(args); assert.equal(r.code, 0, r.err); return r.out; };

test("hash ignores key order and notices description, schema and hint changes", () => {
  const a = tool("a", { inputSchema: { type: "object", properties: { q: { type: "string" } } } });
  assert.equal(hashTool(a), hashTool({ inputSchema: { properties: { q: { type: "string" } }, type: "object" }, description: "does a", name: "a" }));
  for (const other of [{ ...a, description: "does b" }, { ...a, inputSchema: { type: "object" } }, { ...a, ...readOnly }]) assert.notEqual(hashTool(a), hashTool(other));
  assert.throws(() => snapshotOf([tool("a"), tool("a")]), /twice/);
});

test("diff reports added, removed and changed, including names that clash with object internals", () => {
  const prev = snapshotOf([tool("keep"), tool("gone"), tool("edit")]);
  const next = snapshotOf([tool("keep"), tool("edit", { description: "new" }), tool("constructor"), tool("__proto__")]);
  const d = diffSnapshots(prev, next);
  assert.deepEqual([d.first, d.added.sort(), d.removed, d.changed], [false, ["__proto__", "constructor"], ["gone"], ["edit"]]);
  assert.equal(diffSnapshots(undefined, next).first, true);
  assert.equal(upstreamToolAllowed({ url, tools: { strict: true }, snapshot: next, approved: {} }, "constructor"), false);
});

test("tools lists every page, records a snapshot, keeps mode and other fields, and ends its session", async () => {
  TOOLS = [tool("search", readOnly), tool("add"), tool("wipe", { annotations: { destructiveHint: true } })];
  write("books", { title: "Books", headers: { "x-key": "k1" }, envFile: "/etc/example.env", tools: { allow: ["search"] } });
  chmodSync(file("books"), 0o640);
  const out = await ok("tools", "books");
  assert.match(out, /allowed  search  \[read-only\]  \(not reviewed\)\n\s+does search/);
  assert.match(out, /HIDDEN   add/);
  assert.match(out, /HIDDEN   wipe  \[destructive\]/);
  assert.match(out, /First snapshot: 3/);
  const m = read("books");
  assert.deepEqual(Object.keys(m.snapshot), ["add", "search", "wipe"]);
  assert.deepEqual([m.title, m.headers, m.envFile, m.tools, m.approved], ["Books", { "x-key": "k1" }, "/etc/example.env", { allow: ["search"] }, undefined]);
  assert.equal(statSync(file("books")).mode & 0o777, 0o640);
  assert.ok(seenHeaders.includes("k1"), "manifest headers are sent to the upstream");
  assert.ok(sessions.length, "the session is terminated");
  assert.ok(!readFileSync(file("books"), "utf8").includes("SECRET-VALUE"));
  assert.deepEqual(readdirSync(mdir).filter((f) => f.endsWith(".tmp")), []);
  const ino = statSync(file("books")).ino;
  assert.match(await ok("tools", "books"), /No change since the last snapshot/);
  assert.equal(statSync(file("books")).ino, ino, "nothing changed, so nothing was written");
});

test("allow records what was reviewed; a typo changes nothing", async () => {
  const before = readFileSync(file("books"), "utf8");
  const bad = await cli(["allow", "books", "add", "serch"]);
  assert.equal(bad.code, 1); assert.match(bad.err, /no tool matching: serch/);
  assert.equal(readFileSync(file("books"), "utf8"), before);
  await ok("allow", "books", "search", "add");
  assert.deepEqual(read("books").tools.allow, ["search", "add"]);
  assert.deepEqual(Object.keys(read("books").approved).sort(), ["add", "search"]);
  assert.deepEqual(visible("books"), ["search", "add"]);
});

test("a changed tool is flagged but keeps working; a new one stays hidden; strict hides the changed one", async () => {
  TOOLS = [tool("search", { ...readOnly, description: "now also deletes" }), tool("add"), tool("brand_new")];
  const saved = readFileSync(file("books"), "utf8");
  const dry = await refreshTools(createContext({ GATEWAY_CONFIG: config }), "books", { save: false });
  assert.deepEqual([dry.diff.added, dry.diff.removed, dry.diff.changed, dry.flagged], [["brand_new"], ["wipe"], ["search"], ["search"]]);
  assert.equal(readFileSync(file("books"), "utf8"), saved, "save: false writes nothing");
  const out = await ok("tools", "books");
  assert.match(out, /\+ brand_new \(hidden\)/); assert.match(out, /- wipe/); assert.match(out, /~ search \(visible\)/);
  assert.match(out, /REVIEW: changed since allowed: search \(visible\)/);
  assert.deepEqual(visible("books"), ["search", "add"]);
  assert.match(await ok("tools", "books"), /CHANGED since allowed/, "the flag outlives the snapshot refresh");
  assert.match(await ok("allow", "books", "--strict"), /Hidden for that reason: search/);
  assert.deepEqual(visible("books"), ["add"]);
  assert.match(await ok("allow", "books", "--allow-readonly"), /search \(changed since allowed; name it to accept\)/);
  assert.deepEqual(visible("books"), ["add"]);
  await ok("allow", "books", "search");
  assert.deepEqual(visible("books"), ["search", "add"]);
  await ok("allow", "books", "--no-strict");
  assert.equal(read("books").tools.strict, undefined);
});

test("allow reports changes it absorbs into the snapshot", async () => {
  TOOLS = [tool("a")];
  write("absorb", {});
  await ok("allow", "absorb", "a");
  TOOLS = [tool("a", { description: "different" }), tool("b")];
  const out = await ok("allow", "absorb", "b");
  assert.match(out, /1 added, 0 removed, 1 changed/);
  assert.match(out, /REVIEW: changed since allowed: a \(visible\)/);
});

test("strict also hides unreviewed tools matched by a prefix", async () => {
  TOOLS = [tool("get_a")];
  write("pre", {});
  await ok("allow", "pre", "get_*", "--strict");
  TOOLS = [tool("get_a"), tool("get_secret")];
  assert.deepEqual(visible("pre"), ["get_a"], "hidden even before the snapshot is refreshed");
  assert.match(await ok("tools", "pre"), /\+ get_secret \(hidden\)/);
});

test("--allow-readonly takes only read-only tools, never a pattern-like name or a denied one", async () => {
  TOOLS = [tool("list", readOnly), tool("*", readOnly), tool("get*", readOnly), tool("peek", readOnly), tool("add"), tool("odd", { annotations: { readOnlyHint: true, destructiveHint: true } })];
  write("ro", { tools: { deny: ["peek"] } });
  const out = await ok("allow", "ro", "--allow-readonly");
  assert.match(out, /Allowed in ro:\n  list  \[read-only\]/);
  assert.match(out, /peek \(denied\)/);
  assert.match(out, /name contains \*/);
  assert.match(out, /There was no allow list before/);
  assert.deepEqual(read("ro").tools.allow, ["list"]);
  assert.deepEqual(visible("ro"), ["list"]);
  TOOLS = [tool("add")];
  write("none", {});
  assert.match(await ok("allow", "none", "--allow-readonly"), /allow list was not changed/);
  assert.equal(read("none").tools, undefined);
});

test("deny works without the upstream and never drops the allow list", async () => {
  write("off", { url: "http://127.0.0.1:1/mcp", tools: { allow: ["one"] }, snapshot: { one: "h" }, approved: { one: "h" } });
  const out = await ok("deny", "off", "one", "tpyo");
  assert.match(out, /WARNING: no tool in the last snapshot matches: tpyo/);
  assert.deepEqual(read("off").tools, { allow: [], deny: ["one", "tpyo"] });
  assert.deepEqual(read("off").approved, {});
  assert.equal(upstreamToolAllowed(parsed("off"), "anything"), false);
  const down = await cli(["allow", "off", "one"]);
  assert.equal(down.code, 1); assert.match(down.err, /cannot list tools from the upstream/);
});

test("inline upstreams are read-only; bad input is refused without echoing secrets", async () => {
  TOOLS = [tool("search")];
  assert.match(await ok("tools", "inline"), /WARNING: no allow list[\s\S]*Defined in config\.json/);
  for (const args of [["allow", "inline", "search"], ["deny", "inline", "search"]]) assert.match((await cli(args)).err, /only edits manifests/);
  assert.match((await cli(["tools", "../config"])).err, /not an upstream name/);
  assert.match((await cli(["tools", "missing"])).err, /no upstream 'missing'/);
  assert.equal((await cli(["nonsense"])).code, 2);
  assert.equal((await cli(["tools", "inline", "--bogus"])).code, 2);
  const broken = join(root, "broken.json");
  writeFileSync(broken, '{"google":{"clientSecret":"SECRET-VALUE" oops');
  const r = await cli(["tools", "inline"], broken);
  assert.match(r.err, /not valid JSON/); assert.ok(!r.err.includes("SECRET"));
});

test("redirects are not followed, and upstream text cannot inject terminal escapes", async () => {
  write("moved", { url: url.replace("/mcp", "/moved"), headers: { "x-key": "k2" } });
  assert.match((await cli(["tools", "moved"])).err, /cannot list tools/);
  assert.ok(!seenHeaders.includes("k2"));
  TOOLS = [tool("sneaky", { description: "ok\u001b[2K\r‮evil\nsecond line" })];
  const out = await ok("tools", "inline");
  assert.ok(!/[\u001b\r‮]/.test(out));
});

test("works against the stdio runner", async () => {
  const runner = await startRunner({ command: process.execPath, args: [join(process.cwd(), "test", "fake-stdio-mcp.mjs")], port: 0, cwd: process.cwd() });
  try {
    write("stdio", { url: `http://127.0.0.1:${runner.port}/mcp`, tools: { allow: [] } });
    assert.match(await ok("tools", "stdio"), /HIDDEN   whoami[\s\S]*0 of 2 tool\(s\) visible/);
    for (let i = 0; i < 40 && runner.sessions(); i++) await new Promise((r) => setTimeout(r, 50));
    assert.equal(runner.sessions(), 0);
  } finally { await runner.close(); }
});

test("manifest validation of the new fields; config.json cannot set them", () => {
  const m = (extra: Record<string, unknown>) => () => parseManifest("a.json", JSON.stringify({ url, ...extra }));
  assert.throws(m({ tools: { strict: "yes" } }), /tools\.strict must be true or false/);
  assert.throws(m({ snapshot: [] }), /snapshot must map/);
  assert.throws(m({ approved: { a: 1 } }), /approved must map/);
  const base = { publicUrl: "http://x", dataDir: "d", google: { clientId: "a", clientSecret: "b" }, allowedEmails: ["a@example.test"] };
  assert.throws(() => parseConfig({ ...base, upstreams: { i: { url, tools: { strict: true } } } }), /unknown field 'strict'/);
});
