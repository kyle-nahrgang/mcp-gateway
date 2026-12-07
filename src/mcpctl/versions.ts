// Moving an installed upstream to another version, and back again if that does not work.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { upstreamToolAllowed } from "../config.js";
import { fetchOrigin, gitFor, installDeps, resolveRef, unitState, updateSubmodules, waitAnswer } from "./install.js";
import { installedVersion, readState, remoteVersion, short, writeState, type Managed } from "./managed.js";
import { clean, CliError, type Context } from "./lib.js";
import { formatDiff, refreshTools, type ToolReport } from "./refresh.js";
import { isLoopbackAddress, listeners, settings } from "./system.js";

/** Local changes in a clone, as `git status` lines. Installed node_modules do not count. */
async function dirty(ctx: Context, dir: string): Promise<string[]> {
  const out = await gitFor(ctx).must("--no-optional-locks", "-C", dir, "status", "--porcelain", "--untracked-files=normal", "--ignore-submodules=untracked");
  return out.split("\n").filter((l) => l && !/^\?\? (.*\/)?node_modules\/$/.test(l));
}

/** Refuse before anything changes: local edits would be lost, and the remote must be the manifest's. */
export async function preflight(ctx: Context, m: Managed): Promise<string> {
  if (m.upstream.credentials) throw new CliError(`'${m.name}' takes per-user credentials, so a new version cannot be health checked; update it with mcpctl add ${m.name}`);
  const current = await installedVersion(ctx, m.source, m.dir);
  if (m.source.kind !== "git") return current;
  const origin = await gitFor(ctx).git("-C", m.dir, "config", "--get", "remote.origin.url");
  if (origin.stdout.trim() !== m.source.url) throw new CliError(`${m.dir} has another remote than the manifest's source; nothing was changed`);
  const changes = await dirty(ctx, m.dir);
  if (changes.length) {
    throw new CliError(`${m.dir} has local changes; nothing was changed. Commit them upstream or remove them: ${changes.slice(0, 5).map((l) => clean(l, 80)).join(", ")}${changes.length > 5 ? ` and ${changes.length - 5} more` : ""}`);
  }
  return current;
}

/** The version to update to, after fetching (git) or asking the registry (npm). */
export async function targetVersion(ctx: Context, m: Managed, current: string): Promise<string> {
  if (m.source.kind !== "git") return remoteVersion(ctx, m.source, current);
  await fetchOrigin(ctx, m.dir);
  return resolveRef(ctx, m.dir, m.source.ref);
}

/** Put a version on disk and install it. `restore` discards what a failed attempt left in the clone. */
async function install(ctx: Context, m: Managed, version: string, restore: boolean): Promise<void> {
  if (m.source.kind === "npm") return installDeps(ctx, m.source, m.dir, m.steps, `${m.source.pkg}@${version}`);
  const { must } = gitFor(ctx);
  await must("-C", m.dir, "checkout", "--quiet", restore ? "--force" : "--no-overwrite-ignore", "--detach", version);
  await updateSubmodules(ctx, m.dir, m.source, restore);
  // The clone had no untracked files when the update began (see preflight), so any here are the failed attempt's.
  if (restore) await must("-C", m.dir, "clean", "--quiet", "-ffd", "-e", "node_modules");
  await installDeps(ctx, m.source, m.dir, m.steps);
}

/** Restart the unit and require initialize, tools/list, an active unit and nothing listening beyond loopback. */
async function restartAndCheck(ctx: Context, m: Managed): Promise<ToolReport> {
  const set = settings(ctx.env);
  const systemctl = (...args: string[]) => ctx.exec(set.systemctl, ["--user", ...args], { capture: true });
  const r = await systemctl("restart", m.unit);
  if (r.code !== 0) throw new CliError(`systemctl --user restart ${m.unit} failed: ${clean(r.stderr || r.stdout, 400)}`);
  const { answered, why } = await waitAnswer(ctx, m.upstream, m.unit);
  if (listeners(set.procNet, m.port).some((a) => !isLoopbackAddress(a))) {
    await systemctl("stop", m.unit);
    throw new CliError(`the server listened on port ${m.port} beyond loopback, so it was stopped`);
  }
  if (!answered) throw new CliError(`${m.unit} did not answer: ${clean(why, 300)}`);
  const state = await unitState(ctx, m.unit);
  if (state !== "active") throw new CliError(`${m.unit} is '${clean(state)}' after the restart`);
  return refreshTools(ctx, m.name, { save: false });
}

/** An unattended update that was not kept because the tools would change. Not a failure. */
export class Held extends CliError {
  constructor(readonly report: ToolReport) { super("the tool list would change"); }
}

/**
 * Change the installed version from `from` to `to`, restart and health check. If anything fails, or `hold`
 * says so, `from` is put back. On success the tool snapshot is saved and the caller records the state.
 */
export async function move(ctx: Context, m: Managed, from: string, to: string, hold?: (r: ToolReport) => boolean): Promise<ToolReport> {
  const before = readState(ctx, m.name, m.source);
  const keep = before.pending ? {} : before;
  writeState(ctx, m.name, { from, to, pending: true });
  try {
    await install(ctx, m, to, false);
    const report = await restartAndCheck(ctx, m);
    if (hold?.(report)) throw new Held(report);
    return await refreshTools(ctx, m.name, { save: true });
  } catch (e) {
    const why = e instanceof Held ? e.message : clean((e as Error).message, 400);
    ctx.out(`${m.name}: ${e instanceof Held ? "held" : "failed"} at ${short(m.source, to)}: ${why}. Restoring ${short(m.source, from)}.`);
    try { await install(ctx, m, from, true); }
    catch (again) {
      throw new CliError(`${why}; AND ${short(m.source, from)} could not be restored: ${clean((again as Error).message, 300)}. Fix the cause, then run mcpctl rollback ${m.name}`);
    }
    writeState(ctx, m.name, { ...keep, skip: to });
    try { await restartAndCheck(ctx, m); }
    catch (again) {
      throw new CliError(`${why}; ${short(m.source, from)} is installed again but does not pass the health check either: ${clean((again as Error).message, 300)}. See mcpctl doctor ${m.name}`);
    }
    ctx.out(`${m.name}: rolled back to ${short(m.source, from)}; it is healthy.`);
    if (e instanceof Held) throw e;
    throw new CliError(`${why}; rolled back to ${short(m.source, from)}`);
  }
}

/** Commit subjects between two versions of a git upstream. */
export async function releaseNotes(ctx: Context, m: Managed, from: string, to: string): Promise<string[]> {
  if (m.source.kind !== "git") return [];
  const log = await gitFor(ctx).git("-C", m.dir, "log", "--no-decorate", "--format=%h %s", "-n", "21", `${from}..${to}`, "--");
  const lines = log.stdout.split("\n").filter(Boolean);
  if (!lines.length) return ["  (no new commits: the new version is older than, or unrelated to, the old one)"];
  return [...lines.slice(0, 20).map((l) => `  ${clean(l, 120)}`), ...(lines.length > 20 ? ["  ..."] : [])];
}

/** The tool changes after a move, with a warning for any new tool the existing policy already shows. */
export function toolLines(r: ToolReport): string[] {
  const shown = r.diff.first ? [] : r.diff.added.filter((n) => upstreamToolAllowed(r.upstream, n));
  return [...formatDiff(r), ...(shown.length ? [`WARNING: new tool(s) already visible because an allow pattern matches: ${shown.map((n) => clean(n)).join(", ")}. Hide with: mcpctl deny ${r.target.name} <tool>`] : [])];
}

/** The commands `move` would run, for --dry-run. */
export function plan(ctx: Context, m: Managed, to: string): string[] {
  const set = settings(ctx.env);
  const run = (...a: string[]) => `  run: ${a.map((x) => (/^[\w@%+=:,./~^-]+$/.test(x) ? x : JSON.stringify(x))).join(" ")}`;
  const lines = m.source.kind === "git"
    ? [run("git", "-C", m.dir, "fetch", "--quiet", "--tags", "--force", "origin"), run("git", "-C", m.dir, "checkout", "--detach", to)]
    : [run(set.npm, "install", "--prefix", m.dir, "--no-audit", "--no-fund", "--", `${m.source.pkg}@${to}`)];
  if (m.source.kind === "git" && existsSync(join(m.dir, ".gitmodules")) && readFileSync(join(m.dir, ".gitmodules"), "utf8").trim()) lines.push(run("git", "-C", m.dir, "submodule", "update", "--init", "--recursive"));
  if (m.source.kind === "git" && !m.steps) lines.push(`  run in ${m.dir}: npm ci or npm install, if the repository has a package.json`);
  for (const s of m.steps ?? []) lines.push(run(...s));
  lines.push(run(set.systemctl, "--user", "restart", m.unit), `  then wait for initialize and tools/list on ${m.upstream.url}; on any failure, restore the current version`);
  return lines;
}
