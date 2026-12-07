import { parseArgs } from "node:util";
import { loadManaged, readState, short, withLock, writeState } from "../managed.js";
import { CliError, type Context } from "../lib.js";
import { move, plan, preflight, toolLines } from "../versions.js";

export const usage = "mcpctl rollback <name> [--dry-run]    go back to the version before the last update";

export async function run(argv: string[], ctx: Context): Promise<void> {
  const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: { "dry-run": { type: "boolean" } } });
  if (positionals.length !== 1) throw new CliError(`usage: ${usage}`);
  const m = loadManaged(ctx, positionals[0]);
  const { name, source } = m;
  const work = async () => {
    const state = readState(ctx, name, source);
    const { from, to, pending } = state;
    if (!from || !to) throw new CliError(`there is no update of '${name}' to undo`);
    // After an unfinished change the clone may be at either end, or (npm) have nothing readable installed.
    const current = pending && source.kind === "npm" ? to : await preflight(ctx, m);
    if (current !== to && !(pending && current === from)) {
      throw new CliError(`'${name}' is at ${short(source, current)}, not where the last update left it; nothing was changed`);
    }
    if (values["dry-run"]) {
      ctx.out(`Dry run: would roll '${name}' back to ${short(source, from)}. Nothing is written or run.`);
      for (const line of plan(ctx, m, from)) ctx.out(line);
      return;
    }
    // If going back fails, return to where we were; after an unfinished change that is the old version itself.
    const report = await move(ctx, m, pending ? from : current, from);
    writeState(ctx, name, to === from ? {} : { skip: to });
    ctx.out(`${name}: rolled back to ${short(source, from)}; it is healthy.`);
    for (const line of toolLines(report)) ctx.out(line);
    ctx.out(`The next mcpctl update ${name} moves forward again (unattended updates leave ${short(source, to)} alone).`);
  };
  await (values["dry-run"] ? work() : withLock(ctx, name, work));
}
