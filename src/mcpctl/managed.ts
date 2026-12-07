// Which upstreams mcpctl installed, what version each has and could have, and what `update` remembers.
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Config, UpstreamConfig } from "../config.js";
import { gitFor } from "./install.js";
import { clean, CliError, readManifest, type Context, type Manifest } from "./lib.js";
import { checkName, parseSource, readUnit, splitCommand, unitName, type Source } from "./service.js";
import { settings } from "./system.js";

export function upstreamNames(cfg: Config): { manifests: Set<string>; names: string[] } {
  const dir = cfg.upstreamsDir!;
  const manifests = new Set((existsSync(dir) ? readdirSync(dir) : []).filter((f) => f.endsWith(".json") && !f.startsWith(".")).map((f) => f.slice(0, -5)));
  return { manifests, names: [...new Set([...manifests, ...Object.keys(cfg.upstreams)])].sort() };
}

/** An upstream `add` did not install. mcpctl reports it and never changes it. */
export class Unmanaged extends CliError {
  constructor(name: string, readonly why: string) { super(`'${name}' is unmanaged (${why}): mcpctl does not change it`); }
}

export interface Managed {
  name: string;
  upstream: UpstreamConfig;
  manifest: Manifest;
  file: string;
  source: Source;
  /** Custom install commands from the manifest, as argument arrays. */
  steps?: string[][];
  port: number;
  unit: string;
  dir: string;
}

export function loadManaged(ctx: Context, name: string): Managed {
  const cfg = ctx.config();
  const set = settings(ctx.env);
  const { manifests } = upstreamNames(cfg);
  if (!manifests.has(name)) {
    if (Object.hasOwn(cfg.upstreams, name)) throw new Unmanaged(name, "defined in config.json");
    throw new CliError(`no upstream '${clean(name)}'`);
  }
  const file = join(cfg.upstreamsDir!, `${name}.json`);
  const { upstream, manifest } = readManifest(file);
  const unit = unitName(name);
  if (manifest.unit !== unit) throw new Unmanaged(name, "its manifest was not written by mcpctl add");
  checkName(name);
  const info = readUnit(join(set.unitDir, unit), name);
  if (info && !info.managed) throw new Unmanaged(name, "its unit file was not written by mcpctl add");
  if (!info) throw new CliError(`${unit} is missing from ${set.unitDir}; run mcpctl add ${name} again`);
  const source = parseSource(manifest.source);
  if (!source || typeof manifest.port !== "number") throw new CliError(`the manifest of '${name}' has no usable source and port; run mcpctl add ${name} again`);
  const steps = (manifest.install as string[] | undefined)?.map((s) => splitCommand(s, "install"));
  return { name, upstream, manifest, file, source, steps, port: manifest.port, unit, dir: join(set.appsDir, name) };
}

const COMMIT = /^[0-9a-f]{40,64}$/;
const VERSION = /^\d[0-9A-Za-z.+-]{0,63}$/;
export const isVersion = (s: Source, v: unknown): v is string => typeof v === "string" && (s.kind === "git" ? COMMIT : VERSION).test(v);
export const short = (s: Source, v: string): string => (s.kind === "git" ? v.slice(0, 7) : v);

/** The commit or package version on disk. */
export async function installedVersion(ctx: Context, source: Source, dir: string): Promise<string> {
  if (source.kind === "git") {
    // Without its own .git, git would answer for (and act on) a repository further up.
    if (!existsSync(join(dir, ".git"))) throw new CliError(`${dir} is not a git clone`);
    return gitFor(ctx).must("-C", dir, "rev-parse", "HEAD");
  }
  let version: unknown;
  try { version = JSON.parse(readFileSync(join(dir, "node_modules", source.pkg, "package.json"), "utf8")).version; } catch { /* reported below */ }
  if (!isVersion(source, version)) throw new CliError(`cannot tell which version of ${source.pkg} is installed in ${dir}`);
  return version;
}

function newest(versions: string[]): string {
  const key = (v: string) => v.split(/[.+-]/).slice(0, 3).map(Number);
  return versions.reduce((best, v) => {
    const a = key(v), b = key(best), i = [0, 1, 2].find((n) => a[n] !== b[n]);
    return i === undefined || a[i] > b[i] ? v : best;
  });
}

/** What the source offers now. Reads the remote or the registry only; nothing on disk changes. */
export async function remoteVersion(ctx: Context, source: Source, current: string): Promise<string> {
  if (source.kind === "npm") {
    const r = await ctx.exec(settings(ctx.env).npm, ["view", "--json", "--", source.spec, "version"], { capture: true, timeoutMs: 60_000 });
    if (r.code !== 0) throw new CliError(`npm view ${source.spec} failed`);
    let found: unknown;
    try { found = JSON.parse(r.stdout); } catch { /* reported below */ }
    const all = (Array.isArray(found) ? found : [found]).filter((v): v is string => isVersion(source, v));
    if (!all.length) throw new CliError(`the registry has no version for ${source.spec}`);
    return newest(all);
  }
  const lines = (await gitFor(ctx).must("ls-remote", "--", source.url)).split("\n");
  const refs = new Map(lines.map((l) => l.split("\t").reverse() as [string, string]));
  const ref = source.ref;
  const found = ref === undefined ? refs.get("HEAD")
    : refs.get(`refs/heads/${ref}`) ?? refs.get(`refs/tags/${ref}^{}`) ?? refs.get(`refs/tags/${ref}`) ?? refs.get(ref);
  if (found) return found;
  if (ref && current.startsWith(ref)) return current; // pinned to a commit
  throw new CliError(`the remote has no ref '${ref ?? "HEAD"}'`);
}

/**
 * What `update` remembers, kept outside the manifest and the app. `from`/`to` are the last change (what
 * `rollback` undoes); `pending` marks one that did not finish; `skip` is a version unattended updates leave alone.
 */
export interface State { from?: string; to?: string; pending?: boolean; skip?: string }

const stateDir = (ctx: Context) => join(settings(ctx.env).appsDir, ".mcpctl");
const stateFile = (ctx: Context, name: string) => join(stateDir(ctx), `${name}.json`);

export function readState(ctx: Context, name: string, source: Source): State {
  let raw: State;
  try { raw = JSON.parse(readFileSync(stateFile(ctx, name), "utf8")) as State; } catch { return {}; }
  const v = (x: unknown) => (isVersion(source, x) ? x : undefined);
  return { from: v(raw.from), to: v(raw.to), skip: v(raw.skip), ...(raw.pending === true ? { pending: true } : {}) };
}

export function writeState(ctx: Context, name: string, state: State): void {
  mkdirSync(stateDir(ctx), { recursive: true, mode: 0o700 });
  const tmp = `${stateFile(ctx, name)}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(state)}\n`, { mode: 0o600 });
  renameSync(tmp, stateFile(ctx, name));
}

export const clearState = (ctx: Context, name: string): void => rmSync(stateFile(ctx, name), { force: true });

/** One `update` or `rollback` of a name at a time (a timer may run while someone types). */
export async function withLock<T>(ctx: Context, name: string, work: () => Promise<T>): Promise<T> {
  const lock = join(stateDir(ctx), `${name}.lock`);
  mkdirSync(stateDir(ctx), { recursive: true, mode: 0o700 });
  const take = () => writeFileSync(lock, String(process.pid), { flag: "wx", mode: 0o600 });
  try { take(); } catch {
    const pid = Number(readFileSync(lock, "utf8"));
    let alive = true;
    try { process.kill(pid, 0); } catch (e) { alive = (e as NodeJS.ErrnoException).code === "EPERM"; }
    if (!pid || alive) throw new CliError(`another mcpctl is changing '${name}' (${lock}); try again, or delete that file if none is running`);
    rmSync(lock, { force: true });
    take();
  }
  try { return await work(); } finally { rmSync(lock, { force: true }); }
}
