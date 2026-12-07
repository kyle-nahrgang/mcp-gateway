import { parseArgs } from "node:util";
import { matchesPattern } from "../../config.js";
import { CliError, findUpstream, requireManifest, updateManifest, type Context } from "../lib.js";

export const usage = "mcpctl deny <name> <tool|prefix*...>    hide and block tools";

/** Needs no contact with the upstream, so a tool can be shut off while it is down or misbehaving. */
export async function run(argv: string[], ctx: Context): Promise<void> {
  const { positionals } = parseArgs({ args: argv, allowPositionals: true, options: {} });
  const [name, ...unwanted] = positionals;
  if (!name || !unwanted.length || unwanted.some((u) => !u)) throw new CliError(`usage: ${usage}`);
  const file = requireManifest(findUpstream(ctx, name));
  let known: string[] | undefined;
  updateManifest(file, (m) => {
    known = m.snapshot && Object.keys(m.snapshot);
    const policy = { ...(m.tools ?? {}) };
    policy.deny = [...new Set([...(policy.deny ?? []), ...unwanted])];
    // An emptied allow list stays as [], which allows nothing. Removing it would allow everything.
    if (policy.allow) policy.allow = policy.allow.filter((a) => !unwanted.includes(a));
    if (m.approved) m.approved = Object.fromEntries(Object.entries(m.approved).filter(([n]) => !unwanted.some((u) => matchesPattern(u, n))));
    m.tools = policy;
  });
  ctx.out(`Denied in ${name}: ${unwanted.join(", ")}`);
  const unmatched = known ? unwanted.filter((u) => !known!.some((n) => matchesPattern(u, n))) : [];
  if (unmatched.length) ctx.out(`WARNING: no tool in the last snapshot matches: ${unmatched.join(", ")}. Check the spelling.`);
}
