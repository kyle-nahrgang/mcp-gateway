import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, mkdirSync, writeFileSync, unlinkSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseConfig, parseManifest } from "../src/config.js";
import { buildApp } from "../src/app.js";

const CB = "https://claude.ai/api/mcp/auth_callback";
const freePort = () => new Promise<number>((r) => { const s = net.createServer().listen(0, "127.0.0.1", () => { const p = (s.address() as net.AddressInfo).port; s.close(() => r(p)); }); });
const listen = (srv: http.Server, port: number) => new Promise<void>((r) => srv.listen(port, "127.0.0.1", r));
const b64 = (b: Buffer) => b.toString("base64url");

let gw: http.Server, google: http.Server, upstream: http.Server, base: string, upUrl: string, mdir: string, dataDir: string;
let registry: ReturnType<typeof buildApp>["registry"];
const logs: string[] = [];
const nonces = new Map<string, string>();
const TOOLS = [{ name: "search" }, { name: "add_candidate" }, { name: "confirm_event" }];
const manifest = (name: string, body: Record<string, unknown>) => writeFileSync(join(mdir, `${name}.json`), JSON.stringify(body));
const reload = () => registry.reload();

before(async () => {
  const [gp, goP, upP] = await Promise.all([freePort(), freePort(), freePort()]);
  base = `http://127.0.0.1:${gp}`; upUrl = `http://127.0.0.1:${upP}/mcp`;
  const root = mkdtempSync(join(tmpdir(), "gw-reg-"));
  dataDir = join(root, "data"); mdir = join(root, "upstreams.d"); mkdirSync(mdir);
  google = http.createServer((req, res) => {
    const u = new URL(req.url!, "http://x");
    if (u.pathname === "/auth") {
      const code = randomBytes(8).toString("hex"); nonces.set(code, u.searchParams.get("nonce")!);
      res.writeHead(302, { location: `${u.searchParams.get("redirect_uri")}?code=${code}&state=${u.searchParams.get("state")}` }).end();
    } else if (u.pathname === "/token") {
      let b = ""; req.on("data", (c) => (b += c)); req.on("end", () => {
        const code = new URLSearchParams(b).get("code")!;
        const payload = { iss: "https://accounts.google.com", aud: "gid", email: "kyle@example.test", email_verified: true, nonce: nonces.get(code), exp: Math.floor(Date.now() / 1000) + 300 };
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ id_token: `x.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.y` }));
      });
    } else res.writeHead(404).end();
  });
  upstream = http.createServer((req, res) => {
    let b = ""; req.on("data", (c) => (b += c)); req.on("end", () => {
      const m = b ? JSON.parse(b) : {};
      const result = m.method === "tools/list" ? { tools: TOOLS } : m.method === "tools/call" ? { content: [{ type: "text", text: "ran " + m.params.name }] } : {};
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: m.id, result }));
    });
  });
  await Promise.all([listen(google, goP), listen(upstream, upP)]);
  const cfg = parseConfig({
    publicUrl: base, port: gp, dataDir, upstreamsDir: mdir, allowedEmails: ["kyle@example.test"],
    google: { clientId: "gid", clientSecret: "gsecret", authUrl: `http://127.0.0.1:${goP}/auth`, tokenUrl: `http://127.0.0.1:${goP}/token` },
    upstreams: { inline: { url: upUrl, tools: { allow: ["search"] } }, clash: { url: upUrl, title: "From config" } },
  });
  const built = buildApp(cfg, { log: (m) => logs.push(m) });
  registry = built.registry;
  gw = built.app.listen(gp, "127.0.0.1") as http.Server;
  await new Promise((r) => gw.once("listening", r));
});
after(() => { registry.stop(); gw.close(); google.close(); upstream.close(); });

async function token(name: string) {
  const resource = `${base}/${name}/mcp`;
  const reg = await fetch(`${base}/register`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ client_name: "Claude", redirect_uris: [CB], token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"], response_types: ["code"] }) });
  const client = (await reg.json()) as { client_id: string };
  const verifier = b64(randomBytes(32)), challenge = b64(createHash("sha256").update(verifier).digest());
  const a = new URL(`${base}/authorize`);
  a.search = new URLSearchParams({ response_type: "code", client_id: client.client_id, redirect_uri: CB, code_challenge: challenge, code_challenge_method: "S256", state: "s", resource, scope: "mcp" }).toString();
  const r1 = await fetch(a, { redirect: "manual" });
  assert.equal(r1.status, 302, `authorize for ${name}`);
  const r2 = await fetch(r1.headers.get("location")!, { redirect: "manual" });
  const r3 = await fetch(r2.headers.get("location")!, { redirect: "manual" });
  const cb = new URL(r3.headers.get("location")!);
  const t = await fetch(`${base}/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "authorization_code", client_id: client.client_id, code: cb.searchParams.get("code")!, code_verifier: verifier, redirect_uri: CB, resource }) });
  assert.equal(t.status, 200);
  return { ...(await t.json()) as { access_token: string; refresh_token: string }, client };
}
const rpc = (name: string, tok: string | null, body: unknown) =>
  fetch(`${base}/${name}/mcp`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...(tok ? { authorization: `Bearer ${tok}` } : {}) }, body: JSON.stringify(body) });
const tools = async (name: string, tok: string) => ((await (await rpc(name, tok, { jsonrpc: "2.0", id: 1, method: "tools/list" })).json()) as { result: { tools: { name: string }[] } }).result.tools.map((t) => t.name);

test("inline upstreams still work with the manifest directory empty", async () => {
  const t = await token("inline");
  assert.deepEqual(await tools("inline", t.access_token), ["search"]);
});

test("adding a manifest publishes a new connector without a restart", async () => {
  assert.equal((await rpc("books", null, { jsonrpc: "2.0", id: 1, method: "tools/list" })).status, 404);
  manifest("books", { title: "Books", url: upUrl, tools: { deny: ["confirm_*"] }, source: "git:example", port: 8999, envFile: "/etc/example.env", run: "node x", unit: "books.service" });
  assert.deepEqual(reload().added, ["books"]);
  const prm = (await (await fetch(`${base}/.well-known/oauth-protected-resource/books/mcp`)).json()) as { resource: string; resource_name: string };
  assert.equal(prm.resource, `${base}/books/mcp`); assert.equal(prm.resource_name, "Books");
  const t = await token("books");
  assert.deepEqual(await tools("books", t.access_token), ["search", "add_candidate"]);
});

test("editing the tool policy takes effect for existing tokens, and other connectors keep their sessions", async () => {
  const books = await token("books"), inline = await token("inline");
  manifest("books", { title: "Books", url: upUrl, tools: { allow: ["search"] } });
  assert.deepEqual(reload().changed, ["books"]);
  assert.deepEqual(await tools("books", books.access_token), ["search"]);
  const call = (await (await rpc("books", books.access_token, { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "add_candidate" } })).json()) as { error: { message: string } };
  assert.match(call.error.message, /not available/);
  assert.deepEqual(await tools("inline", inline.access_token), ["search"]); // untouched
  assert.equal((await fetch(`${base}/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "refresh_token", client_id: inline.client.client_id, refresh_token: inline.refresh_token }) })).status, 200);
});

test("strict mode is enforced by the gateway: changed or unreviewed tools are hidden and refused", async () => {
  const t = await token("books");
  manifest("books", { url: upUrl, tools: { allow: ["*"], strict: true }, snapshot: { search: "a", add_candidate: "b2" }, approved: { search: "a", add_candidate: "b1" } });
  reload();
  assert.deepEqual(await tools("books", t.access_token), ["search"]);
  for (const name of ["add_candidate", "confirm_event"]) {
    const call = (await (await rpc("books", t.access_token, { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name } })).json()) as { error?: { message: string } };
    assert.match(call.error!.message, /not available/);
  }
  manifest("books", { url: upUrl, tools: { allow: ["*"] }, snapshot: { search: "a", add_candidate: "b2" }, approved: { search: "a", add_candidate: "b1" } });
  reload();
  assert.deepEqual(await tools("books", t.access_token), ["search", "add_candidate", "confirm_event"]); // flagged only
  manifest("books", { title: "Books", url: upUrl, tools: { allow: ["search"] } });
  reload();
});

test("an unchanged reload changes nothing", () => {
  const r = reload();
  assert.deepEqual([r.added, r.changed, r.removed, r.errors], [[], [], [], []]);
});

test("removing a manifest ends its tokens and refresh tokens, and leaves others alone", async () => {
  const books = await token("books"), inline = await token("inline");
  unlinkSync(join(mdir, "books.json"));
  assert.deepEqual(reload().removed, ["books"]);
  assert.equal((await rpc("books", books.access_token, { jsonrpc: "2.0", id: 1, method: "tools/list" })).status, 404);
  assert.equal((await fetch(`${base}/.well-known/oauth-protected-resource/books/mcp`)).status, 404);
  // even if the same name comes back, the old tokens do not: they were deleted, not just hidden
  manifest("books", { url: upUrl });
  reload();
  assert.equal((await rpc("books", books.access_token, { jsonrpc: "2.0", id: 1, method: "tools/list" })).status, 401);
  const refresh = await fetch(`${base}/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "refresh_token", client_id: books.client.client_id, refresh_token: books.refresh_token }) });
  assert.equal(refresh.status, 400);
  assert.deepEqual(await tools("inline", inline.access_token), ["search"]);
  unlinkSync(join(mdir, "books.json")); reload();
  const audit = readFileSync(join(dataDir, "audit.log"), "utf8");
  assert.match(audit, /"event":"upstreams_reload"/);
});

test("authorize refuses a removed upstream", async () => {
  const a = new URL(`${base}/authorize`);
  const reg = await (await fetch(`${base}/register`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ redirect_uris: [CB], token_endpoint_auth_method: "none" }) })).json() as { client_id: string };
  a.search = new URLSearchParams({ response_type: "code", client_id: reg.client_id, redirect_uri: CB, code_challenge: "x".repeat(43), code_challenge_method: "S256", resource: `${base}/books/mcp`, scope: "mcp" }).toString();
  const r = await fetch(a, { redirect: "manual" });
  assert.ok(r.status === 400 || (r.status === 302 && /error=/.test(r.headers.get("location")!)), `status ${r.status}`);
});

test("an invalid manifest is rejected and logged, and the last good one stays in force", async () => {
  manifest("keep", { title: "Keep", url: upUrl, tools: { allow: ["search"] } });
  reload();
  const t = await token("keep");
  writeFileSync(join(mdir, "keep.json"), "{ not json");
  const r = reload();
  assert.equal(r.errors.length, 1); assert.match(r.errors[0], /keep\.json: not valid JSON/);
  assert.ok(logs.some((l) => l.includes("keep.json") && l.includes("keeping the previous version")));
  assert.deepEqual(await tools("keep", t.access_token), ["search"]);
  assert.deepEqual(reload().errors, [], "the same bad file is not re-reported on every poll");
  // a rejected edit that would loosen the policy does not apply either
  manifest("keep", { title: "Keep", url: upUrl, tool: { allow: ["search"] } });
  assert.match(reload().errors[0], /keep\.json: unknown field 'tool'/);
  assert.deepEqual(await tools("keep", t.access_token), ["search"]);
  manifest("keep", { title: "Keep", url: upUrl }); // fixed: now applies
  assert.deepEqual(reload().changed, ["keep"]);
  assert.deepEqual(await tools("keep", t.access_token), ["search", "add_candidate", "confirm_event"]);
  unlinkSync(join(mdir, "keep.json")); reload();
});

test("a never-valid manifest adds nothing", () => {
  writeFileSync(join(mdir, "broken.json"), "[]");
  assert.match(reload().errors[0], /broken\.json: must be a JSON object/);
  assert.ok(!registry.names().includes("broken"));
  unlinkSync(join(mdir, "broken.json")); reload();
});

test("a manifest with the same name as a config.json entry wins, and the gateway says so", async () => {
  assert.equal(registry.get("clash")!.title, "From config");
  manifest("clash", { title: "From manifest", url: upUrl });
  assert.deepEqual(reload().changed, ["clash"]);
  assert.equal(registry.get("clash")!.title, "From manifest");
  assert.ok(logs.some((l) => l.includes("manifest 'clash' overrides the config.json entry")));
  unlinkSync(join(mdir, "clash.json"));
  assert.deepEqual(reload().changed, ["clash"]); // falls back to the config.json entry
  assert.equal(registry.get("clash")!.title, "From config");
});

test("manifests keep the loopback guard", () => {
  assert.throws(() => parseManifest("evil.json", JSON.stringify({ url: "https://evil.example.com/mcp" })), /evil\.json: url must be a loopback or tailnet address/);
  assert.throws(() => parseManifest("evil.json", JSON.stringify({ url: "http://10.0.0.5:80/mcp" })), /loopback or tailnet/);
  assert.throws(() => parseManifest("evil.json", JSON.stringify({ url: "ftp://127.0.0.1/mcp" })), /http or https/);
  assert.throws(() => parseManifest("evil.json", JSON.stringify({})), /url is required/);
  manifest("evil", { url: "https://evil.example.com/mcp" });
  assert.match(reload().errors[0], /loopback or tailnet/);
  assert.ok(!registry.names().includes("evil"));
  unlinkSync(join(mdir, "evil.json")); reload();
});

test("manifest validation names the file and field", () => {
  const u = (extra: Record<string, unknown>) => JSON.stringify({ url: "http://127.0.0.1:1/mcp", ...extra });
  assert.throws(() => parseManifest("a.json", u({ name: "b" })), /a\.json: name 'b' must match the file name 'a'/);
  assert.throws(() => parseManifest("Bad_Name.json", u({})), /lowercase/);
  assert.throws(() => parseManifest("a.json", u({ tools: { allow: "search" } })), /a\.json: tools\.allow must be a list of strings/);
  assert.throws(() => parseManifest("a.json", u({ tools: { block: [] } })), /tools has unknown field 'block'/);
  assert.throws(() => parseManifest("a.json", u({ headers: { x: 1 } })), /headers must map names to strings/);
  assert.throws(() => parseManifest("a.json", u({ port: "80" })), /port must be a number/);
  assert.throws(() => parseManifest("a.json", u({ credentials: { title: "T", fields: [{ name: "Bad", label: "L" }] } })), /credential field 'Bad'/);
  assert.equal(parseManifest("a.json", u({ title: "A", credentials: { title: "T", fields: [{ name: "user", label: "L" }] } })).upstream.credentials!.fields[0].name, "user");
});

test("the directory missing or unreadable is not fatal; files that are not manifests are ignored", () => {
  writeFileSync(join(mdir, "notes.txt"), "hi"); writeFileSync(join(mdir, ".hidden.json"), "{}");
  mkdirSync(join(mdir, "dir.json"));
  const r = reload();
  assert.deepEqual([r.added, r.changed, r.removed, r.errors], [[], [], [], []]);
});

test("start() picks up file changes by itself (watch plus poll)", async () => {
  const { Registry } = await import("../src/registry.js");
  const dir = mkdtempSync(join(tmpdir(), "gw-watch-"));
  const events: string[] = [];
  const reg = new Registry({}, { dir, log: () => {}, pollMs: 100, onChange: (r) => events.push(`+${r.added} ~${r.changed} -${r.removed}`) });
  reg.start();
  const until = async (f: () => boolean) => { for (let i = 0; i < 60 && !f(); i++) await new Promise((r) => setTimeout(r, 50)); assert.ok(f(), events.join(" | ")); };
  try {
    writeFileSync(join(dir, "w.json"), JSON.stringify({ url: upUrl }));
    await until(() => reg.names().includes("w"));
    writeFileSync(join(dir, "w.json"), JSON.stringify({ url: upUrl, title: "New title" }));
    await until(() => reg.get("w")?.title === "New title");
    unlinkSync(join(dir, "w.json"));
    await until(() => !reg.names().includes("w"));
  } finally { reg.stop(); }
});
