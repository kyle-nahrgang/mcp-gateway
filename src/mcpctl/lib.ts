import { chmodSync, closeSync, existsSync, fsyncSync, openSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { loadConfig, parseManifest, type Config, type UpstreamConfig } from "../config.js";
import { CliError } from "./errors.js";
import { realExec, type Exec } from "./system.js";

export { CliError };

export interface Context {
  configPath: string;
  /** Where mcpctl's own settings come from (see system.ts), and how it runs programs. */
  env: NodeJS.ProcessEnv;
  exec: Exec;
  config(): Config;
  out(line: string): void;
}
export interface Command { usage: string; run(argv: string[], ctx: Context): Promise<void> }

export function createContext(env: NodeJS.ProcessEnv = process.env, out: (line: string) => void = (l) => console.log(l), exec: Exec = realExec): Context {
  const configPath = env.GATEWAY_CONFIG || join(homedir(), ".config", "mcp-gateway", "config.json");
  let cached: Config | undefined;
  return {
    configPath, out, env, exec,
    config() {
      try { return (cached ??= loadConfig(configPath)); }
      catch (e) {
        // A JSON parse error quotes the file, and config.json holds a secret: never echo it.
        const why = e instanceof SyntaxError ? "not valid JSON" : (e as Error).message;
        throw new CliError(`cannot load ${configPath}: ${why}`);
      }
    },
  };
}

/** Text that came from an upstream: one line, no terminal escapes or direction overrides, bounded. */
export function clean(s: unknown, max = 200): string {
  const t = String(s ?? "").replace(/\s+/g, " ").replace(/[\p{Cc}\p{Cf}]/gu, "").trim();
  return t.length > max ? `${t.slice(0, max)}...` : t;
}

export interface Target {
  name: string;
  upstream: UpstreamConfig;
  /** The manifest path. Absent for an upstream defined inline in config.json, which mcpctl never edits. */
  file?: string;
}

export function findUpstream(ctx: Context, name: string): Target {
  const cfg = ctx.config();
  if (!/^[a-z0-9][a-z0-9-]{0,30}$/.test(name)) throw new CliError(`'${name}' is not an upstream name`);
  const file = join(cfg.upstreamsDir!, `${name}.json`);
  if (existsSync(file)) return { name, file, upstream: readManifest(file).upstream };
  if (Object.hasOwn(cfg.upstreams, name)) return { name, upstream: cfg.upstreams[name] };
  throw new CliError(`no upstream '${name}' (no manifest in ${cfg.upstreamsDir} and no entry in config.json)`);
}

/** Read and validate a manifest. A JSON parse error quotes the file, which may hold header secrets: never echo it. */
export function readManifest(file: string): { upstream: UpstreamConfig; manifest: Manifest } {
  const text = readFileSync(file, "utf8");
  try { return { upstream: parseManifest(basename(file), text).upstream, manifest: JSON.parse(text) as Manifest }; }
  catch (e) { throw new CliError((e as Error).message.replace(/not valid JSON.*/s, "not valid JSON")); }
}

export function requireManifest(t: Target): string {
  if (!t.file) throw new CliError(`'${t.name}' is defined in config.json; mcpctl only edits manifests. Move it to upstreams.d/${t.name}.json first`);
  return t.file;
}

export type Manifest = Record<string, unknown> & {
  tools?: { allow?: string[]; deny?: string[]; strict?: boolean };
  snapshot?: Record<string, string>;
  approved?: Record<string, string>;
};

const MAX_MANIFEST_BYTES = 256 * 1024; // the gateway refuses larger files

/**
 * Read a manifest fresh, apply `mutate` and write it back atomically (temp file and rename), keeping its mode.
 * The result is validated first, so mcpctl never writes a file the gateway would reject. Nothing is written
 * when nothing changed.
 */
export function updateManifest(file: string, mutate: (m: Manifest) => void): UpstreamConfig {
  const path = realpathSync(file); // a symlinked manifest stays a symlink
  const before = readFileSync(path, "utf8");
  parseManifest(basename(file), before);
  const m = JSON.parse(before) as Manifest;
  const unchanged = JSON.stringify(m);
  mutate(m);
  const text = `${JSON.stringify(m, null, 2)}\n`;
  const { upstream } = parseManifest(basename(file), text);
  if (JSON.stringify(m) === unchanged) return upstream;
  if (Buffer.byteLength(text) > MAX_MANIFEST_BYTES) throw new CliError(`${basename(file)} would exceed ${MAX_MANIFEST_BYTES} bytes; not written`);
  const mode = statSync(path).mode & 0o7777;
  const tmp = join(dirname(path), `.${basename(path)}.${process.pid}.tmp`); // the gateway ignores dot files
  const fd = openSync(tmp, "wx", 0o600);
  try {
    try { writeFileSync(fd, text); fsyncSync(fd); } finally { closeSync(fd); }
    chmodSync(tmp, mode);
    renameSync(tmp, path);
  } catch (e) {
    try { unlinkSync(tmp); } catch { /* already gone */ }
    throw e;
  }
  return upstream;
}
