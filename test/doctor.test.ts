// doctor against a real gateway app and a fake host (see host.ts): what it reports, what it must not print.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, symlinkSync, readdirSync, readFileSync, statSync, writeFileSync, rmSync } from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { buildApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import * as add from "../src/mcpctl/commands/add.js";
import * as doctor from "../src/mcpctl/commands/doctor.js";
import { freePort, makeHost, makeRepo, SERVER } from "./host.js";

const host = makeHost("mcpctl-doctor-");
const { root, mcpctl, flags } = host;
const repo = makeRepo(join(root, "repo"));
const envFile = join(root, "envs", "books", "env");
let gateway: Server, port: number, built: ReturnType<typeof buildApp>;

const funnel = (more: object = {}, handlers: object = {}) => JSON.stringify({
  TCP: { "443": { HTTPS: true }, "8443": { HTTPS: true } },
  Web: { "host.example.test:443": { Handlers: { "/": { Proxy: `http://127.0.0.1:${port}` }, ...handlers } }, "host.example.test:8443": { Handlers: { "/": { Proxy: "http://127.0.0.1:9" } } } },
  AllowFunnel: { "host.example.test:443": true, ...more },
});
const files = (dir = root): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((d) => {
  const path = join(dir, d.name);
  if (d.name === ".git") return [];
  return d.isDirectory() ? files(path) : [`${path} ${statSync(path).mode} ${readFileSync(path).toString("base64")}`];
}).sort();
const report = async (...args: string[]) => {
  try { return { ok: true, out: await mcpctl(doctor, args) }; }
  catch (e) { assert.match((e as Error).message, /check\(s\) failed/); return { ok: false, out: host.out() }; }
};

const listening = async (url: URL) => {
  for (;;) { try { await (await fetch(url)).arrayBuffer(); return; } catch { await new Promise((r) => setTimeout(r, 50)); } }
};

before(async () => {
  host.writeConfig();
  built = buildApp(loadConfig(host.env.GATEWAY_CONFIG!), { log: () => {} });
  await new Promise<void>((ok) => (gateway = built.app.listen(0, "127.0.0.1", () => ok())));
  port = (gateway.address() as AddressInfo).port;
  host.writeConfig({ port });
  repo.commit("one", { "server.mjs": SERVER, "spec.json": JSON.stringify({ tools: ["search"] }) });
  await mcpctl(add, ["books", "--git", repo.dir, "--run", "node server.mjs", "--http", "--env-key", "API_TOKEN", "--port", String(await freePort())]);
  writeFileSync(envFile, "API_TOKEN=ENV-SECRET-VALUE\n");
  built.registry.reload();
  flags.units.set("mcp-gateway.service", "active");
  flags.funnel = funnel();
  writeFileSync(join(root, "data", "audit.log"), `${JSON.stringify({ ts: "2026-01-02T03:04:05.000Z", event: "mcp", upstream: "books", tools: ["search"], args: "ARGUMENT-VALUE", email: "a@example.test" })}\n`);
});
after(async () => { gateway.closeAllConnections(); gateway.close(); await host.close(); });

test("a healthy host passes, and doctor changes nothing", async () => {
  const before = files();
  const { ok, out } = await report();
  assert.ok(ok, out);
  for (const line of [/OK +gateway: mcp-gateway\.service is active/, /OK +gateway: Funnel publishes only 443/, /OK +books: mcp-up-books\.service is active/,
    /OK +books: answers initialize and tools\/list \(1 tool\(s\)\)/, /OK +books: env file is private/, /OK +books: tools match/, /OK +books: gateway route asks for sign-in/,
    /INFO +books: last call through the gateway 2026-01-02T03:04:05\.000Z/]) assert.match(out, line);
  assert.doesNotMatch(out, /SECRET|ARGUMENT|example\.test|FAIL|WARN/);
  assert.deepEqual(files(), before);
  assert.ok(!existsSync(join(root, "apps", ".mcpctl", "books.json")));
});

test("it warns when a unit got no file system sandbox", async () => {
  const ns = (who: string, id: string) => { mkdirSync(join(root, "proc", who, "ns"), { recursive: true }); symlinkSync(`mnt:[${id}]`, join(root, "proc", who, "ns", "mnt")); };
  ns("self", "1"); ns("11", "1"); ns("22", "2");
  flags.pids.set("mcp-up-books.service", 11);
  flags.pids.set("mcp-gateway.service", 22);
  const { ok, out } = await report();
  assert.ok(ok, out);
  assert.match(out, /WARN +books: mcp-up-books\.service has no file system sandbox/);
  assert.doesNotMatch(out, /gateway\.service has no file system sandbox/);
  flags.pids.clear();
  for (const who of ["self", "11", "22"]) rmSync(join(root, "proc", who), { recursive: true });
});

test("it says which upstream is broken and why, without printing secrets or replies", async () => {
  chmodSync(envFile, 0o644);
  writeFileSync(envFile, "API_TOKEN=\nPLAIN=ENV-SECRET-VALUE\nPASTEDSECRETabc=\n");
  writeFileSync(join(root, "apps", "books", "spec.json"), JSON.stringify({ tools: ["search", "added_later"] }));
  await host.restart("books");
  await listening(new URL(host.manifest("books").url));
  await mcpctl(add, ["err", "--git", repo.dir, "--run", "node server.mjs", "--http", "--port", String(await freePort())]);
  writeFileSync(join(root, "apps", "err", "spec.json"), JSON.stringify({ tools: [], error: true }));
  writeFileSync(join(root, "upstreams.d", "broken.json"), '{"headers":{"x":"HEADER-SECRET" oops');
  host.writeConfig({ port, upstreams: { gone: { url: `http://127.0.0.1:${await freePort()}/mcp`, headers: { authorization: "HEADER-SECRET" } } } });
  flags.funnel = funnel({ "host.example.test:8443": true }, { "/admin": { Proxy: "http://127.0.0.1:9" } });
  await host.restart("err");
  await listening(new URL(host.manifest("err").url));
  flags.units.set("mcp-up-err.service", "failed");
  const before = files();
  const { ok, out } = await report();
  assert.ok(!ok);
  for (const line of [/FAIL +books: env file .* has mode 644 +\[fix: chmod 600/, /FAIL +books: env file has empty value\(s\): API_TOKEN, line 3/,
    /WARN +books: tools: \+ added_later \(hidden\)/, /FAIL +broken: manifest is invalid: broken\.json: not valid JSON/,
    /FAIL +gone: does not answer initialize and tools\/list: ECONNREFUSED/, /INFO +gone: unmanaged/, /FAIL +gone: gateway route answers 404/,
    /FAIL +err: mcp-up-err\.service is failed/, /FAIL +err: does not answer initialize and tools\/list: HTTP 500/, /FAIL +gateway: Funnel: port 8443 is public/, /FAIL +gateway: Funnel: 443 path '\/admin'/]) assert.match(out, line);
  assert.doesNotMatch(out, /SECRET|ARGUMENT|LEAKED|example\.test/);
  assert.deepEqual(files(), before);
  flags.units.delete("mcp-up-err.service");
});

test("one upstream or the gateway can be checked alone", async () => {
  const { out } = await report("gone");
  assert.match(out, /FAIL +gone: does not answer/);
  assert.doesNotMatch(out, /books|gateway: mcp/);
  assert.doesNotMatch((await report("gateway")).out, /books|gone/);
  flags.funnel = "{}";
  assert.match((await report("gateway")).out, /WARN +gateway: Funnel does not publish 443/);
  await assert.rejects(mcpctl(doctor, ["nothing"]), /no upstream/);
});
