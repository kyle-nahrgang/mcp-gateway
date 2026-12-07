// Everything mcpctl touches outside the manifests: programs, directories and ports. All of it can be redirected,
// so tests never reach the real systemd, home directory or `claude`.
import { spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { createServer } from "node:net";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { Config } from "../config.js";
import { CliError } from "./errors.js";

export interface ExecOptions { cwd?: string; env?: NodeJS.ProcessEnv; capture?: boolean; timeoutMs?: number }
export interface ExecResult { code: number; stdout: string; stderr: string }
/** Run a program with an argument array. Never through a shell. */
export type Exec = (cmd: string, args: string[], opts?: ExecOptions) => Promise<ExecResult>;

export const realExec: Exec = (cmd, args, opts = {}) => new Promise((ok, fail) => {
  const out = opts.capture ? "pipe" : "inherit";
  const child = spawn(cmd, args, { cwd: opts.cwd, env: opts.env, stdio: ["ignore", out, out], timeout: opts.timeoutMs });
  let stdout = "", stderr = "";
  child.stdout?.on("data", (c) => (stdout += c));
  child.stderr?.on("data", (c) => (stderr += c));
  child.on("error", (e: NodeJS.ErrnoException) => fail(new CliError(`cannot run ${cmd}: ${e.code ?? e.message}`)));
  child.on("close", (code) => ok({ code: code ?? 1, stdout, stderr }));
});

export function settings(env: NodeJS.ProcessEnv) {
  const dir = (value: string | undefined, ...fallback: string[]) => resolve(value || join(homedir(), ...fallback));
  const [from, to] = (env.MCPCTL_PORTS || "8101-8999").split("-").map(Number);
  return {
    appsDir: dir(env.MCPCTL_APPS_DIR, "mcp"),
    unitDir: dir(env.MCPCTL_UNIT_DIR, ".config", "systemd", "user"),
    envDir: dir(env.MCPCTL_ENV_DIR, ".config"),
    ports: { from, to },
    startTimeoutMs: Number(env.MCPCTL_START_TIMEOUT_MS || 60_000),
    procNet: env.MCPCTL_PROC_NET || "/proc/net",
    procDir: env.MCPCTL_PROC_DIR || "/proc",
    systemctl: env.MCPCTL_SYSTEMCTL || "systemctl",
    claude: env.MCPCTL_CLAUDE || "claude",
    npm: env.MCPCTL_NPM || "npm",
    tailscale: env.MCPCTL_TAILSCALE || "tailscale",
    gatewayUnit: env.MCPCTL_GATEWAY_UNIT || "mcp-gateway.service",
  };
}

/** Local addresses (kernel hex form) of every TCP socket listening on `port`. */
export function listeners(procNet: string, port: number): string[] {
  const found: string[] = [];
  for (const file of ["tcp", "tcp6"]) {
    let text: string;
    try { text = readFileSync(join(procNet, file), "utf8"); }
    catch (e) {
      if (file === "tcp6" && (e as NodeJS.ErrnoException).code === "ENOENT") continue; // IPv6 off
      throw new CliError(`cannot read ${join(procNet, file)}, so listening ports cannot be checked`);
    }
    for (const line of text.split("\n").slice(1)) {
      const [, local, , state] = line.trim().split(/\s+/);
      const [address, hexPort] = (local ?? "").split(":");
      if (state === "0A" && parseInt(hexPort, 16) === port) found.push(address);
    }
  }
  return found;
}

export const isLoopbackAddress = (a: string): boolean =>
  a.length === 8 ? a.endsWith("7F") : a === `${"0".repeat(24)}01000000` || (a.startsWith("0000000000000000FFFF0000") && a.endsWith("7F"));

/** Ports that config.json or a manifest already speaks for, whether or not anything listens there now. */
function claimedPorts(cfg: Config): Set<number> {
  const claimed = new Set<number>([cfg.port]);
  const add = (u: { url?: unknown; port?: unknown }) => {
    if (typeof u.port === "number") claimed.add(u.port);
    try { claimed.add(Number(new URL(String(u.url)).port)); } catch { /* no usable url */ }
  };
  for (const u of Object.values(cfg.upstreams)) add(u);
  const dir = cfg.upstreamsDir!;
  for (const f of existsSync(dir) ? readdirSync(dir) : []) {
    if (!f.endsWith(".json") || f.startsWith(".")) continue;
    try { add(JSON.parse(readFileSync(join(dir, f), "utf8"))); } catch { /* a broken manifest claims nothing */ }
  }
  return claimed;
}

const canBind = (port: number) => new Promise<boolean>((ok) => {
  const server = createServer();
  server.once("error", () => ok(false));
  server.listen(port, "127.0.0.1", () => server.close(() => ok(true)));
});

export async function allocatePort(cfg: Config, env: NodeJS.ProcessEnv, wanted?: number): Promise<number> {
  const { ports, procNet } = settings(env);
  const claimed = claimedPorts(cfg);
  const free = async (p: number) => !claimed.has(p) && !listeners(procNet, p).length && canBind(p);
  if (wanted !== undefined) {
    if (!Number.isInteger(wanted) || wanted < 1024 || wanted > 65535) throw new CliError("--port must be between 1024 and 65535");
    if (!(await free(wanted))) throw new CliError(`port ${wanted} is in use or already claimed`);
    return wanted;
  }
  for (let p = ports.from; p <= ports.to; p++) if (await free(p)) return p;
  throw new CliError(`no free port between ${ports.from} and ${ports.to}`);
}
