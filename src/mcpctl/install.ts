// Getting code onto disk and a unit answering: shared by `add`, `update` and `rollback`.
// Every program is run with an argument array. What to run comes from mcpctl's caller (a command line or the
// manifest mcpctl wrote), never from a file in the downloaded code.
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { UpstreamConfig } from "../config.js";
import { listUpstreamTools } from "./discover.js";
import { clean, CliError, type Context } from "./lib.js";
import type { Source } from "./service.js";
import { settings } from "./system.js";

export function gitFor(ctx: Context, protocols = "file:https:ssh") {
  const env = { ...process.env, ...ctx.env, GIT_TERMINAL_PROMPT: "0", GIT_ALLOW_PROTOCOL: protocols };
  const git = (...args: string[]) => ctx.exec("git", args, { capture: true, env });
  const must = async (...args: string[]) => {
    const r = await git(...args);
    if (r.code !== 0) {
      const verb = args[0] === "-C" ? args.slice(2).find((a) => !a.startsWith("-")) : args.find((a) => !a.startsWith("-"));
      throw new CliError(`git ${verb} failed: ${clean(r.stderr, 400)}`);
    }
    return r.stdout.trim();
  };
  return { git, must };
}

/** Bring a clone up to date with its remote without touching the working tree. */
export async function fetchOrigin(ctx: Context, dir: string): Promise<void> {
  const { must } = gitFor(ctx);
  await must("-C", dir, "fetch", "--quiet", "--tags", "--force", "origin");
  await must("-C", dir, "remote", "set-head", "origin", "--auto");
}

/** The commit a ref means after a fetch: the remote branch of that name first, else a tag or commit. */
export async function resolveRef(ctx: Context, dir: string, ref = "HEAD"): Promise<string> {
  const { git, must } = gitFor(ctx);
  const remote = await git("-C", dir, "rev-parse", "--verify", "--quiet", `origin/${ref}^{commit}`);
  return remote.code === 0 ? remote.stdout.trim() : must("-C", dir, "rev-parse", "--verify", `${ref}^{commit}`);
}

/**
 * Check out the submodules the current commit records. Their URLs come from the repository, so local paths are
 * only allowed when the repository itself is local.
 */
export async function updateSubmodules(ctx: Context, dir: string, source: Source & { kind: "git" }, force = false): Promise<void> {
  if (!existsSync(join(dir, ".gitmodules"))) return;
  const local = source.url.startsWith("/") || source.url.startsWith("file:");
  await gitFor(ctx, local ? "file:https:ssh" : "https:ssh").must("-C", dir, "submodule", "--quiet", "update", "--init", "--recursive", ...(force ? ["--force"] : []));
}

export async function mustRun(ctx: Context, cmd: string, args: string[], cwd?: string): Promise<void> {
  const r = await ctx.exec(cmd, args, { cwd });
  if (r.code !== 0) throw new CliError(`'${[cmd, ...args.slice(0, 3)].join(" ")} ...' failed with exit code ${r.code}`);
}

/**
 * Install dependencies in `dir`. For git, `steps` (when given) replace the default npm step; for npm they run
 * after the package install. `spec` is the package to install, by default the one in the source.
 */
export async function installDeps(ctx: Context, source: Source, dir: string, steps: string[][] | undefined, spec?: string): Promise<void> {
  const { npm } = settings(ctx.env);
  if (source.kind === "npm") {
    mkdirSync(dir, { recursive: true });
    await mustRun(ctx, npm, ["install", "--prefix", dir, "--no-audit", "--no-fund", "--", spec ?? source.spec], dir);
  } else if (!steps) {
    const has = (f: string) => existsSync(join(dir, f));
    if (has("package-lock.json") || has("npm-shrinkwrap.json")) await mustRun(ctx, npm, ["ci", "--no-audit", "--no-fund"], dir);
    // Writing a lockfile the repository does not have would dirty the tree and go stale at the next update.
    else if (has("package.json")) await mustRun(ctx, npm, ["install", "--no-package-lock", "--no-audit", "--no-fund"], dir);
  }
  for (const [cmd, ...args] of steps ?? []) await mustRun(ctx, cmd, args, dir);
}

export const unitState = async (ctx: Context, unit: string): Promise<string> =>
  (await ctx.exec(settings(ctx.env).systemctl, ["--user", "is-active", unit], { capture: true })).stdout.trim();

/** Wait until the upstream answers initialize and tools/list, the unit fails, or the start timeout passes. */
export async function waitAnswer(ctx: Context, upstream: UpstreamConfig, unit: string): Promise<{ answered: boolean; why: string }> {
  const deadline = Date.now() + settings(ctx.env).startTimeoutMs;
  let why = "";
  for (;;) {
    try { await listUpstreamTools(upstream); return { answered: true, why: "" }; } catch (e) { why = (e as Error).message; }
    if (Date.now() >= deadline || (await unitState(ctx, unit)) === "failed") return { answered: false, why };
    await sleep(300);
  }
}
