// Read-only health report. It never prints a value from config.json, a manifest header or an env file, nothing
// an upstream replied with besides tool names, and nothing from the audit log besides times.
import { closeSync, fstatSync, openSync, readFileSync, readlinkSync, readSync, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { parseArgs } from "node:util";
import type { Config } from "../../config.js";
import { parseEnvFile } from "../../runner.js";
import { unitState } from "../install.js";
import { loadManaged, readState, Unmanaged, upstreamNames, type Managed } from "../managed.js";
import { clean, CliError, readManifest, type Context } from "../lib.js";
import { formatDiff, refreshTools } from "../refresh.js";
import { isLoopbackAddress, listeners, settings } from "../system.js";

export const usage = "mcpctl doctor [<name>]    say what is broken and why; exit 1 if anything failed. Changes nothing";

type Report = (level: "OK" | "WARN" | "FAIL" | "INFO", what: string, fix?: string) => void;

export async function run(argv: string[], ctx: Context): Promise<void> {
  const { positionals } = parseArgs({ args: argv, allowPositionals: true, options: {} });
  if (positionals.length > 1) throw new CliError(`usage: ${usage}`);
  let failed = 0;
  const reportFor = (who: string): Report => (level, what, fix) => {
    if (level === "FAIL") failed++;
    ctx.out(`${level.padEnd(4)}  ${clean(who, 40)}: ${what}${fix ? `  [fix: ${fix}]` : ""}`);
  };
  const gw = reportFor("gateway");
  let cfg: Config | undefined;
  try { cfg = ctx.config(); } catch (e) { gw("FAIL", clean((e as Error).message, 300), `correct ${ctx.configPath}`); }
  if (cfg) {
    const { names, manifests } = upstreamNames(cfg);
    const [only] = positionals;
    if (only && only !== "gateway" && !names.includes(only)) throw new CliError(`no upstream '${clean(only)}'`);
    const audit = lastCalls(cfg.dataDir);
    if (!only || only === "gateway") await checkGateway(ctx, cfg, gw, audit.get(""));
    for (const name of only ? names.filter((n) => n === only) : names) await checkUpstream(ctx, cfg, name, manifests.has(name), reportFor(name), audit.get(name));
  }
  if (failed) throw new CliError(`${failed} check(s) failed`);
  ctx.out("No failed checks.");
}

const gatewayBase = (cfg: Config) => {
  const host = cfg.host === "0.0.0.0" || cfg.host === "::" ? "127.0.0.1" : cfg.host.includes(":") ? `[${cfg.host}]` : cfg.host;
  return `http://${host}:${cfg.port}`;
};
const get = (url: string, init: RequestInit = {}) => fetch(url, { ...init, redirect: "error", signal: AbortSignal.timeout(10_000) });

async function checkUnit(ctx: Context, unit: string, report: Report): Promise<void> {
  try {
    const state = await unitState(ctx, unit);
    if (state === "active") { report("OK", `${unit} is active`); await checkSandbox(ctx, unit, report); }
    else report("FAIL", `${unit} is ${clean(state, 30) || "unknown"}`, `journalctl --user -u ${unit}; systemctl --user restart ${unit}`);
  } catch (e) { report("FAIL", `cannot ask about ${unit}: ${clean((e as Error).message)}`, "run this in the user's login session"); }
}

/**
 * A user unit may ask for ProtectSystem, ProtectHome and the like and have systemd skip them without an error
 * (Ubuntu's AppArmor limit on unprivileged user namespaces does this). A service that really got them has its
 * own mount namespace, so one that shares ours did not.
 */
async function checkSandbox(ctx: Context, unit: string, report: Report): Promise<void> {
  const set = settings(ctx.env);
  try {
    const r = await ctx.exec(set.systemctl, ["--user", "show", "-p", "MainPID", "--value", unit], { capture: true });
    const pid = Number(r.stdout.trim());
    if (!Number.isInteger(pid) || pid <= 0) return;
    const mounts = (who: string) => readlinkSync(join(set.procDir, who, "ns", "mnt"));
    if (mounts(String(pid)) === mounts("self")) report("WARN", `${unit} has no file system sandbox: it can read and change whatever your user can`, "only run code you trust; see Sandboxing in the README");
  } catch { /* cannot tell */ }
}

function checkLoopback(ctx: Context, port: number, report: Report): void {
  try {
    if (listeners(settings(ctx.env).procNet, port).some((a) => !isLoopbackAddress(a))) report("FAIL", `port ${port} is listened on beyond loopback`, "make the server bind 127.0.0.1");
  } catch (e) { report("WARN", clean((e as Error).message)); }
}

async function checkGateway(ctx: Context, cfg: Config, report: Report, last: string | undefined): Promise<void> {
  const unit = settings(ctx.env).gatewayUnit;
  await checkUnit(ctx, unit, report);
  checkLoopback(ctx, cfg.port, report);
  try {
    const health = await get(`${gatewayBase(cfg)}/healthz`);
    const meta = await get(`${gatewayBase(cfg)}/.well-known/oauth-authorization-server`);
    await Promise.all([health.arrayBuffer(), meta.arrayBuffer()]);
    if (health.ok && meta.ok) report("OK", `answers on port ${cfg.port} with sign-in metadata`);
    else report("FAIL", `port ${cfg.port} answers healthz ${health.status} and sign-in metadata ${meta.status}`, `journalctl --user -u ${unit}`);
  } catch { report("FAIL", `nothing answers on port ${cfg.port}`, `journalctl --user -u ${unit}`); }
  await checkFunnel(ctx, cfg, report);
  report("INFO", last ? `last audit log entry ${last}` : "no audit log entry found");
}

interface Serve {
  TCP?: Record<string, { TCPForward?: string }>;
  Web?: Record<string, { Handlers?: Record<string, { Proxy?: string }> }>;
  AllowFunnel?: Record<string, boolean>;
  Foreground?: Record<string, Serve>;
}

/** Funnel must publish 443 to the gateway and nothing else. Host names are never printed. */
async function checkFunnel(ctx: Context, cfg: Config, report: Report): Promise<void> {
  let serve: Serve;
  try {
    const r = await ctx.exec(settings(ctx.env).tailscale, ["funnel", "status", "--json"], { capture: true, timeoutMs: 15_000 });
    if (r.code !== 0) throw new Error();
    serve = (JSON.parse(r.stdout.trim() || "{}") ?? {}) as Serve;
  } catch { return report("FAIL", "cannot read the Funnel status, so what is public is unknown", "tailscale funnel status"); }
  const gateway = new RegExp(`^http://(127\\.0\\.0\\.1|localhost):${cfg.port}/?$`);
  const wrong = new Map<string, string>();
  let published = false;
  for (const c of [serve, ...Object.values(serve.Foreground ?? {})]) {
    for (const [hostPort, on] of Object.entries(c.AllowFunnel ?? {})) {
      if (!on) continue;
      const port = String(Number(hostPort.slice(hostPort.lastIndexOf(":") + 1)));
      const off = `sudo tailscale funnel --https=${port} off`;
      if (port !== "443") { wrong.set(`port ${port} is public`, off); continue; }
      published = true;
      if (c.TCP?.[port]?.TCPForward) wrong.set("443 forwards raw TCP", off);
      for (const [path, h] of Object.entries(c.Web?.[hostPort]?.Handlers ?? {})) {
        if (path !== "/" || !gateway.test(h.Proxy ?? "")) wrong.set(`443 path '${clean(path, 60)}' does not go to the gateway on port ${cfg.port}`, "tailscale funnel status, then remove that handler");
      }
    }
  }
  for (const [what, fix] of wrong) report("FAIL", `Funnel: ${what}`, fix);
  if (!published) report("WARN", "Funnel does not publish 443, so claude.ai cannot reach the gateway", `sudo tailscale funnel --bg --https=443 http://127.0.0.1:${cfg.port}`);
  else if (!wrong.size) report("OK", "Funnel publishes only 443, to the gateway");
}

/** Why a request failed, as a code only: the message may quote what the server sent. */
function reason(e: unknown): string {
  const cause = (e as { cause?: { code?: unknown; name?: string; cause?: { code?: unknown } } }).cause;
  const code = cause?.cause?.code ?? cause?.code;
  if (code === -32001 || cause?.name === "TimeoutError") return "timed out";
  if (typeof code === "number") return code >= 100 && code < 600 ? `HTTP ${code}` : `MCP error ${code}`;
  return typeof code === "string" && /^[A-Z0-9_]{3,40}$/.test(code) ? code : "unusable reply";
}

function checkEnvFile(path: string, report: Report): void {
  let text: string, mode: number;
  try { mode = statSync(path).mode & 0o777; text = readFileSync(path, "utf8"); }
  catch (e) { return report("FAIL", `env file ${clean(path)} cannot be read (${(e as NodeJS.ErrnoException).code})`, `create it with mode 600`); }
  if (mode !== 0o600 && mode !== 0o400) report("FAIL", `env file ${clean(path)} has mode ${mode.toString(8)}`, `chmod 600 ${clean(path)}`);
  const empty: string[] = [];
  text.split(/\r?\n/).forEach((line, i) => {
    for (const [key, value] of Object.entries(parseEnvFile(line))) {
      // A pasted secret ending in "=" would parse as a key, so only conventional variable names are shown.
      if (!value) empty.push(/^[A-Z][A-Z0-9]*(_[A-Z0-9]+)+$/.test(key) && key.length <= 40 ? key : `line ${i + 1}`);
    }
  });
  if (empty.length) report("FAIL", `env file has empty value(s): ${empty.join(", ")}`, `fill them in ${clean(path)}, then restart the unit`);
  else if (mode === 0o600 || mode === 0o400) report("OK", "env file is private and has no empty values");
}

async function checkRoute(cfg: Config, name: string, report: Report): Promise<void> {
  const metadata = `/.well-known/oauth-protected-resource/${name}/mcp`;
  try {
    const closed = await get(`${gatewayBase(cfg)}/${name}/mcp`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    const meta = await get(`${gatewayBase(cfg)}${metadata}`);
    await closed.arrayBuffer();
    const body = meta.ok ? ((await meta.json()) as { resource?: string }) : (await meta.arrayBuffer(), {});
    if (closed.status === 401 && closed.headers.get("www-authenticate")?.includes(`${cfg.publicUrl}${metadata}`) && (body as { resource?: string }).resource === `${cfg.publicUrl}/${name}/mcp`) {
      report("OK", "gateway route asks for sign-in and serves its metadata");
    } else report("FAIL", `gateway route answers ${closed.status} (want 401) and metadata ${meta.status} (want 200 for this upstream)`, "check that the gateway loaded the manifest (journalctl) and is the current build");
  } catch { report("FAIL", "gateway route cannot be reached", "see the gateway checks"); }
}

async function checkUpstream(ctx: Context, cfg: Config, name: string, hasManifest: boolean, report: Report, last: string | undefined): Promise<void> {
  let upstream = cfg.upstreams[name];
  if (hasManifest) {
    try { upstream = readManifest(join(cfg.upstreamsDir!, `${name}.json`)).upstream; }
    catch (e) { return report("FAIL", `manifest is invalid: ${clean((e as Error).message, 300)}`, "correct the file; the gateway keeps the last good version"); }
  }
  let managed: Managed | undefined;
  try { managed = loadManaged(ctx, name); }
  catch (e) {
    if (e instanceof Unmanaged) report("INFO", `unmanaged (${e.why}): unit, env file and updates are not checked`);
    else report("FAIL", clean((e as Error).message, 300), `mcpctl add ${name}`);
  }
  if (managed) {
    if (readState(ctx, name, managed.source).pending) report("FAIL", "an update did not finish", `mcpctl rollback ${name}`);
    await checkUnit(ctx, managed.unit, report);
    if (typeof managed.manifest.envFile === "string") checkEnvFile(managed.manifest.envFile, report);
  }
  const url = new URL(upstream.url);
  if (/^(127\.|localhost$|\[::1\]$)/.test(url.hostname) && url.port) checkLoopback(ctx, Number(url.port), report);

  const logs = managed ? `journalctl --user -u ${managed.unit}` : "check the service behind it";
  if (upstream.credentials) report("INFO", "takes per-user credentials, so its tools cannot be listed from here");
  else {
    try {
      const r = await refreshTools(ctx, name, { save: false });
      report("OK", `answers initialize and tools/list (${r.tools.length} tool(s))`);
      if (hasManifest) {
        const { added, removed, changed, first } = r.diff;
        if (first) report("WARN", "no tool snapshot stored", `mcpctl tools ${name}`);
        else if (added.length || removed.length || changed.length || r.flagged.length || !r.upstream.tools?.allow) {
          for (const line of formatDiff(r)) if (!line.startsWith("  Accept with")) report("WARN", `tools: ${line.trim()}`);
          report("INFO", "to review the tools", `mcpctl tools ${name}`);
        } else report("OK", "tools match the stored snapshot");
      }
    } catch (e) { report("FAIL", `does not answer initialize and tools/list: ${reason(e)}`, logs); }
  }
  await checkRoute(cfg, name, report);
  report("INFO", last ? `last call through the gateway ${last}` : "no call in the recent audit log");
}

/** Times of the latest entry ("") and of the latest call per upstream, from the end of the audit log. */
function lastCalls(dataDir: string): Map<string, string> {
  const last = new Map<string, string>();
  if (!isAbsolute(dataDir)) return last;
  let text = "";
  try {
    const fd = openSync(join(dataDir, "audit.log"), "r");
    try {
      const size = fstatSync(fd).size;
      const buf = Buffer.alloc(Math.min(size, 1024 * 1024));
      text = buf.toString("utf8", 0, readSync(fd, buf, 0, buf.length, size - buf.length));
    } finally { closeSync(fd); }
  } catch { return last; }
  for (const line of text.split("\n")) {
    try {
      const e = JSON.parse(line) as { ts?: unknown; event?: unknown; upstream?: unknown };
      if (typeof e.ts !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z$/.test(e.ts)) continue;
      last.set("", e.ts);
      if (e.event === "mcp" && typeof e.upstream === "string") last.set(e.upstream, e.ts);
    } catch { /* a cut or broken line */ }
  }
  return last;
}
