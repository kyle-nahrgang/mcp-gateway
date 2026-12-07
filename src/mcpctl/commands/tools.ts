import { parseArgs } from "node:util";
import { changedSinceAllowed, upstreamToolAllowed } from "../../config.js";
import { clean, CliError, type Context } from "../lib.js";
import { formatDiff, hints, refreshTools } from "../refresh.js";

export const usage = "mcpctl tools <name> [--full] [--no-save]    list the upstream's tools and what changed";

export async function run(argv: string[], ctx: Context): Promise<void> {
  const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: { full: { type: "boolean" }, "no-save": { type: "boolean" } } });
  if (positionals.length !== 1) throw new CliError(`usage: ${usage}`);
  const r = await refreshTools(ctx, positionals[0], { save: !values["no-save"] });
  for (const t of r.tools) {
    const shown = upstreamToolAllowed(r.upstream, t.name);
    const marks = [
      r.diff.added.includes(t.name) && !r.diff.first && "NEW",
      changedSinceAllowed(r.upstream, t.name) && "CHANGED since allowed",
      shown && r.target.file && !Object.hasOwn(r.upstream.approved ?? {}, t.name) && "not reviewed",
    ].filter(Boolean).join(", ");
    ctx.out(`${shown ? "allowed" : "HIDDEN "}  ${clean(t.name, 128)}  ${hints(t)}${marks ? `  (${marks})` : ""}`.trimEnd());
    if (t.description) ctx.out(`         ${clean(t.description, values.full ? 20_000 : 160)}`);
  }
  ctx.out("");
  ctx.out(`${r.tools.filter((t) => upstreamToolAllowed(r.upstream, t.name)).length} of ${r.tools.length} tool(s) visible${r.upstream.tools?.strict ? " (strict)" : ""}.`);
  for (const line of formatDiff(r)) ctx.out(line);
  if (values["no-save"] && r.target.file) ctx.out("Not saved: the gateway still uses the stored snapshot.");
  if (!r.target.file) ctx.out("Defined in config.json: no snapshot is stored.");
}
