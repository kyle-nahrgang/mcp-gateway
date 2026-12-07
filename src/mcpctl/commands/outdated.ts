import { parseArgs } from "node:util";
import { installedVersion, loadManaged, readState, remoteVersion, short, Unmanaged, upstreamNames } from "../managed.js";
import { clean, CliError, type Context } from "../lib.js";

export const usage = "mcpctl outdated [<name>]    compare each upstream with its remote or the registry; changes nothing";

export async function run(argv: string[], ctx: Context): Promise<void> {
  const { positionals } = parseArgs({ args: argv, allowPositionals: true, options: {} });
  if (positionals.length > 1) throw new CliError(`usage: ${usage}`);
  const names = positionals.length ? positionals : upstreamNames(ctx.config()).names;
  if (!names.length) return ctx.out("No upstreams.");
  let failed = 0;
  for (const name of names) {
    try {
      const m = loadManaged(ctx, name);
      const current = await installedVersion(ctx, m.source, m.dir);
      const latest = await remoteVersion(ctx, m.source, current);
      const note = readState(ctx, name, m.source).pending ? ` (an update did not finish: mcpctl rollback ${name})` : "";
      ctx.out(latest === current ? `${name}: up to date at ${short(m.source, current)}${note}` : `${name}: OUTDATED ${short(m.source, current)} -> ${short(m.source, latest)}${note}`);
    } catch (e) {
      if (e instanceof Unmanaged) ctx.out(`${clean(name)}: unmanaged (${e.why})`);
      else { failed++; ctx.out(`${clean(name)}: ERROR: ${clean((e as Error).message, 400)}`); }
    }
  }
  if (failed) throw new CliError(`${failed} upstream(s) could not be checked`);
}
