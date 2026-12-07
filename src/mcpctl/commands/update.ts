import { parseArgs } from "node:util";
import { loadManaged, readState, remoteVersion, short, Unmanaged, upstreamNames, withLock, writeState, type Managed } from "../managed.js";
import { clean, CliError, updateManifest, type Context } from "../lib.js";
import type { ToolReport } from "../refresh.js";
import { Held, move, plan, preflight, releaseNotes, targetVersion, toolLines } from "../versions.js";

export const usage = "mcpctl update (<name> | --all) [--auto] [--dry-run]    update, health check, roll back on failure (--auto: only --auto-ok ones, only if tools stay the same)\n  mcpctl update <name> (--auto-ok | --no-auto-ok)    allow or forbid unattended updates";

const changed = (r: ToolReport) => r.diff.first || !!(r.diff.added.length || r.diff.removed.length || r.diff.changed.length);

async function update(ctx: Context, m: Managed, auto: boolean, dryRun: boolean): Promise<void> {
  const { name, source } = m;
  if (auto && m.manifest.autoOk !== true) return ctx.out(`${name}: skipped, not marked --auto-ok.`);
  const state = readState(ctx, name, source);
  if (state.pending) throw new CliError(`an earlier change to '${name}' did not finish; run mcpctl rollback ${name} first`);
  const current = await preflight(ctx, m);
  const to = dryRun ? await remoteVersion(ctx, source, current) : await targetVersion(ctx, m, current);
  if (to === current) return ctx.out(`${name}: up to date at ${short(source, current)}.`);
  if (auto && state.skip === to) return ctx.out(`${name}: HELD, ${short(source, to)} was not kept before. Update by hand: mcpctl update ${name}`);
  if (dryRun) {
    ctx.out(`Dry run: would update '${name}' from ${short(source, current)} to ${short(source, to)}. Nothing is written or run.`);
    for (const line of plan(ctx, m, to)) ctx.out(line);
    return;
  }
  let report: ToolReport;
  try {
    report = await move(ctx, m, current, to, auto ? changed : undefined);
  } catch (e) {
    if (!(e instanceof Held)) throw e;
    for (const line of toolLines(e.report)) ctx.out(line);
    return ctx.out(`${name}: HELD at ${short(source, current)}. Review and apply by hand: mcpctl update ${name}`);
  }
  writeState(ctx, name, { from: current, to });
  ctx.out(`${name}: updated ${short(source, current)} -> ${short(source, to)}.`);
  for (const line of await releaseNotes(ctx, m, current, to)) ctx.out(line);
  for (const line of toolLines(report)) ctx.out(line);
  ctx.out(`Undo with: mcpctl rollback ${name}`);
}

export async function run(argv: string[], ctx: Context): Promise<void> {
  const { values, positionals } = parseArgs({
    args: argv, allowPositionals: true,
    options: { all: { type: "boolean" }, auto: { type: "boolean" }, "dry-run": { type: "boolean" }, "auto-ok": { type: "boolean" }, "no-auto-ok": { type: "boolean" } },
  });
  if (positionals.length !== (values.all ? 0 : 1)) throw new CliError(`usage: ${usage}`);
  const dryRun = !!values["dry-run"];

  if (values["auto-ok"] || values["no-auto-ok"]) {
    if (values.all || values.auto || (values["auto-ok"] && values["no-auto-ok"])) throw new CliError(`usage: ${usage}`);
    const m = loadManaged(ctx, positionals[0]);
    const on = !!values["auto-ok"];
    if (!dryRun) updateManifest(m.file, (x) => { if (on) x.autoOk = true; else delete x.autoOk; });
    return ctx.out(`${dryRun ? "Dry run: would set" : "Set"} unattended updates of '${m.name}' ${on ? "on: applied only when the tool list stays the same" : "off"}.`);
  }

  const one = (name: string) => {
    const m = loadManaged(ctx, name);
    const work = () => update(ctx, m, !!values.auto, dryRun);
    return dryRun ? work() : withLock(ctx, m.name, work);
  };
  if (!values.all) return one(positionals[0]);
  let failed = 0;
  for (const name of upstreamNames(ctx.config()).names) {
    try { await one(name); }
    catch (e) {
      if (e instanceof Unmanaged) ctx.out(`${clean(name)}: unmanaged (${e.why}), not touched.`);
      else { failed++; ctx.out(`${clean(name)}: FAILED: ${clean((e as Error).message, 600)}`); }
    }
  }
  if (failed) throw new CliError(`${failed} upstream(s) failed to update`);
}
