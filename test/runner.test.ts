import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import http from "node:http";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { startRunner, parseEnvFile, type Runner } from "../src/runner.js";


let dir: string, script: string, envFile: string, runner: Runner;
const logs: string[] = [];
const url = (r: Runner) => new URL(`http://127.0.0.1:${r.port}/mcp`);
const text = (r: unknown) => (r as { content: { text: string }[] }).content[0].text;
async function connect(r: Runner) {
  const client = new Client({ name: "t", version: "1" });
  await client.connect(new StreamableHTTPClientTransport(url(r)));
  return client;
}
const end = async (c: Client) => { await (c.transport as StreamableHTTPClientTransport).terminateSession(); await c.close(); };
const until = async (f: () => boolean) => { for (let i = 0; i < 400 && !f(); i++) await new Promise((r) => setTimeout(r, 50)); };
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

before(async () => {
  dir = mkdtempSync(join(tmpdir(), "gw-runner-"));
  script = join(process.cwd(), "test", "fake-stdio-mcp.mjs");
  envFile = join(dir, "env");
  writeFileSync(envFile, "# comment\nFAKE_SECRET='s3cret value'\nexport OTHER=1\n");
  chmodSync(envFile, 0o600);
  process.env.NOT_PASSED = "should-not-reach-child";
  // cwd is the repo so the fake finds the SDK in node_modules
  runner = await startRunner({ command: process.execPath, args: [script], cwd: process.cwd(), port: 0, envFile, log: (l) => logs.push(l), maxSessions: 3, idleMs: 60_000 });
});
after(async () => { await runner.close(); });

test("parseEnvFile handles comments, quotes and export", () => {
  assert.deepEqual(parseEnvFile("# c\nA=1\nB = 'two words'\nexport C=\"x=y\"\nbad line\n1X=no\n"), { A: "1", B: "two words", C: "x=y" });
});

test("lists and calls tools through HTTP; env comes from the file and nothing else leaks", async () => {
  const c = await connect(runner);
  const tools = (await c.listTools()).tools.map((t) => t.name).sort();
  assert.deepEqual(tools, ["bump", "whoami"]);
  const who = JSON.parse(text(await c.callTool({ name: "whoami", arguments: {} })));
  assert.equal(who.secret, "s3cret value");
  assert.equal(who.leaked, null);
  await end(c);
});

test("each session gets its own child; state is not shared; DELETE stops the child", async () => {
  const a = await connect(runner), b = await connect(runner);
  assert.equal(text(await a.callTool({ name: "bump", arguments: {} })), "1");
  assert.equal(text(await a.callTool({ name: "bump", arguments: {} })), "2");
  assert.equal(text(await b.callTool({ name: "bump", arguments: {} })), "1");
  const pa = JSON.parse(text(await a.callTool({ name: "whoami", arguments: {} }))).pid;
  const pb = JSON.parse(text(await b.callTool({ name: "whoami", arguments: {} }))).pid;
  assert.notEqual(pa, pb);
  await end(a);
  await until(() => !alive(pa));
  assert.equal(alive(pa), false);
  assert.equal(alive(pb), true);
  await end(b);
});

test("binds to loopback only and rejects foreign Host headers", async () => {
  const res = await new Promise<number>((ok) => {
    const req = http.request({ host: "127.0.0.1", port: runner.port, path: "/mcp", method: "POST", headers: { host: "evil.example.test" } }, (r) => { r.resume(); ok(r.statusCode ?? 0); });
    req.end("{}");
  });
  assert.equal(res, 403);
  const { networkInterfaces } = await import("node:os");
  const other = Object.values(networkInterfaces()).flat().find((i) => i && !i.internal && i.family === "IPv4");
  if (other) {
    const code = await new Promise<string>((ok) => { const r = http.get({ host: other.address, port: runner.port, path: "/healthz", timeout: 1000 }, () => ok("connected")); r.on("error", (e: NodeJS.ErrnoException) => ok(e.code ?? "error")); r.on("timeout", () => { r.destroy(); ok("timeout"); }); });
    assert.notEqual(code, "connected");
  }
});

test("requests without a session must initialize first; unknown sessions are 404", async () => {
  const post = (headers: Record<string, string>, body: unknown) => fetch(url(runner), { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers }, body: JSON.stringify(body) });
  assert.equal((await post({}, { jsonrpc: "2.0", id: 1, method: "tools/list" })).status, 400);
  assert.equal((await post({ "mcp-session-id": "nope" }, { jsonrpc: "2.0", id: 1, method: "tools/list" })).status, 404);
  assert.equal((await fetch(url(runner))).status, 400);
});

test("session cap returns 503 and healthz works", async () => {
  const held = [await connect(runner), await connect(runner), await connect(runner)];
  await assert.rejects(connect(runner));
  const h = await (await fetch(`http://127.0.0.1:${runner.port}/healthz`)).json();
  assert.equal(h.ok, true);
  await Promise.all(held.map(end));
});

test("idle sessions are reaped and their child stopped", async () => {
  // Long enough that a loaded machine does not go idle between two calls of this test.
  const r = await startRunner({ command: process.execPath, args: [script], cwd: process.cwd(), port: 0, idleMs: 1500, log: () => {} });
  try {
    const c = await connect(r);
    const pid = JSON.parse(text(await c.callTool({ name: "whoami", arguments: {} }))).pid;
    await until(() => r.sessions() === 0);
    assert.equal(r.sessions(), 0);
    await until(() => !alive(pid));
    assert.equal(alive(pid), false);
    await c.close();
  } finally { await r.close(); }
});

test("a session is not idle while its child still owes a reply (slow start)", async () => {
  const slow = `await new Promise((r) => setTimeout(r, 700)); await import(${JSON.stringify(pathToFileURL(script).href)});`;
  const r = await startRunner({ command: process.execPath, args: ["--input-type=module", "-e", slow], cwd: process.cwd(), port: 0, idleMs: 100, log: () => {} });
  try {
    const c = new Client({ name: "t", version: "1" });
    await c.connect(new StreamableHTTPClientTransport(url(r)), { timeout: 10_000 });
    await c.close();
  } finally { await r.close(); }
});

test("a child that never answers gets its caller an error, not silence", async () => {
  const child = pidScript("mute");
  const r = await startRunner({ command: process.execPath, args: [child.path], port: 0, requestMs: 300, log: () => {} });
  try {
    const body = await (await post(r)).text();
    assert.match(body, /did not answer in time/);
    await until(() => r.sessions() === 0);
    assert.equal(r.sessions(), 0);
  } finally { await r.close(); }
});

test("a command that cannot start gives a clean 502 and the runner keeps serving", async () => {
  const r = await startRunner({ command: join(dir, "does-not-exist"), port: 0, log: (l) => logs.push(l) });
  await assert.rejects(connect(r));
  assert.equal((await fetch(`http://127.0.0.1:${r.port}/healthz`)).status, 200);
  await r.close();
});

test("a missing env file refuses the session and never prints values", async () => {
  const r = await startRunner({ command: process.execPath, args: [script], port: 0, envFile: join(dir, "missing"), log: (l) => logs.push(l) });
  await assert.rejects(connect(r));
  await r.close();
  assert.ok(logs.some((l) => l.includes("cannot read env file")));
  assert.ok(!logs.join("\n").includes("s3cret"));
});

test("a child that exits ends its session", async () => {
  const crash = join(dir, "crash.mjs");
  writeFileSync(crash, `process.stdin.once("data", () => process.exit(0));`);
  const r = await startRunner({ command: process.execPath, args: [crash], port: 0, log: () => {} });
  await assert.rejects(connect(r));
  await until(() => r.sessions() === 0);
  assert.equal(r.sessions(), 0);
  await r.close();
});

// A child that records its pid and then waits on stdin, like a real server.
const pidScript = (name: string) => {
  const path = join(dir, `${name}.mjs`), out = join(dir, `${name}.pid`);
  writeFileSync(path, `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(out)}, String(process.pid)); process.stdin.resume();`);
  // Several children may write this file in turn: take the pid from one read, never 0 from a half-written file
  // (signalling pid 0 reaches our own process group, which always looks alive).
  return { path, pid: async () => { let pid = 0; await until(() => (pid = existsSync(out) ? Number(readFileSync(out, "utf8")) : 0) > 0); return pid; } };
};
const initialize = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } };
const post = (r: Runner, accept = "application/json, text/event-stream") => fetch(url(r), { method: "POST", headers: { "content-type": "application/json", accept }, body: JSON.stringify(initialize) });

test("a refused initialize stops its child and frees its slot", async () => {
  const child = pidScript("refused");
  const r = await startRunner({ command: process.execPath, args: [child.path], port: 0, maxSessions: 1, log: () => {} });
  try {
    for (let i = 0; i < 3; i++) assert.equal((await post(r, "application/json")).status, 406, "not 503: the slot was freed");
    const pid = await child.pid();
    await until(() => !alive(pid));
    assert.equal(alive(pid), false);
  } finally { await r.close(); }
});

test("close stops a child whose initialize was never answered, and waits for it", async () => {
  const child = pidScript("silent");
  const r = await startRunner({ command: process.execPath, args: [child.path], port: 0, log: () => {} });
  const res = await post(r);
  const pid = await child.pid();
  await r.close();
  assert.equal(alive(pid), false);
  await res.body?.cancel().catch(() => {});
});

test("a child that exits at once never leaves a request unanswered", async () => {
  const r = await startRunner({ command: "true", port: 0, maxSessions: 1, log: () => {} });
  try {
    for (let i = 0; i < 25; i++) {
      const res = await post(r);
      assert.notEqual(res.status, 503);
      await res.text(); // ends only if the runner answered or gave up
      await until(() => r.sessions() === 0);
    }
  } finally { await r.close(); }
});
