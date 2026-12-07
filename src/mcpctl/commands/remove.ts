import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { clearState } from "../managed.js";
import { clean, CliError, type Context } from "../lib.js";
import { checkName, readUnit, revokeTokens, unitName } from "../service.js";
import { settings } from "../system.js";

export const usage = "mcpctl remove <name> [--delete-env] [--dry-run]    unpublish, revoke its sign-ins, stop and delete what add installed";

export async function run(argv: string[], ctx: Context): Promise<void> {
  const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: { "delete-env": { type: "boolean" }, "dry-run": { type: "boolean" } } });
  if (positionals.length !== 1) throw new CliError(`usage: ${usage}`);
  const name = checkName(positionals[0]);
  const cfg = ctx.config();
  const set = settings(ctx.env);
  const unit = unitName(name);
  const file = join(cfg.upstreamsDir!, `${name}.json`);
  const unitFile = join(set.unitDir, unit);
  const dir = join(set.appsDir, name);

  let manifest: { unit?: unknown; envFile?: unknown } | undefined, unreadable = false;
  if (existsSync(file)) { try { manifest = JSON.parse(readFileSync(file, "utf8")); } catch { unreadable = true; } }
  const info = readUnit(unitFile, name);
  // Either half is enough, so a remove that was interrupted can be finished.
  if (!(manifest?.unit === unit || ((!manifest || unreadable) && info?.managed))) {
    if (manifest || unreadable) throw new CliError(`${file} was not created by mcpctl add; delete it yourself to unpublish it`);
    if (Object.hasOwn(cfg.upstreams, name)) throw new CliError(`'${name}' is defined in config.json, which mcpctl never edits`);
    throw new CliError(`no upstream '${name}' that mcpctl added`);
  }
  if (info && !info.managed) throw new CliError(`${unitFile} was not created by mcpctl add; nothing was changed`);
  const envFile = typeof manifest?.envFile === "string" ? manifest.envFile : join(set.envDir, name, "env");

  if (values["dry-run"]) {
    ctx.out(`Dry run: would delete ${file}, revoke sign-ins for '${name}', run ${set.systemctl} --user disable --now ${unit},`);
    ctx.out(`delete ${unitFile} and ${dir}${info?.claude ? ", remove it from Claude Code" : ""}, and ${values["delete-env"] ? "delete" : "keep"} ${envFile}. Nothing was changed.`);
    return;
  }

  rmSync(file, { force: true }); // first: the gateway stops publishing it at once
  await revokeTokens(cfg, name);
  ctx.out(`Unpublished '${name}' and revoked its sign-ins.`);
  const systemctl = (...args: string[]) => ctx.exec(set.systemctl, ["--user", ...args], { capture: true });
  if (info) {
    const r = await systemctl("disable", "--now", unit);
    if (r.code !== 0) throw new CliError(`could not stop ${unit}: ${clean(r.stderr || r.stdout)}. Run mcpctl remove ${name} again once systemctl works`);
    rmSync(unitFile, { force: true });
    await systemctl("daemon-reload");
    ctx.out(`Stopped and deleted ${unit}.`);
  }
  if (info?.claude) {
    const r = await ctx.exec(set.claude, ["mcp", "remove", "-s", "user", name], { capture: true }).catch((e: Error) => ({ code: 1, stdout: "", stderr: e.message }));
    ctx.out(r.code === 0 ? "Removed it from Claude Code." : `WARNING: remove it from Claude Code yourself: claude mcp remove -s user ${name}`);
  }
  rmSync(dir, { recursive: true, force: true });
  clearState(ctx, name);
  ctx.out(`Deleted ${dir}.`);
  if (values["delete-env"]) { rmSync(envFile, { force: true }); ctx.out(`Deleted ${envFile}.`); }
  else if (existsSync(envFile)) ctx.out(`Kept ${envFile} (--delete-env removes it).`);
}
