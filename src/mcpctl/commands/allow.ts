import { parseArgs } from "node:util";
import { changedSinceAllowed, matchesPattern, upstreamToolAllowed } from "../../config.js";
import { diffSnapshots, snapshotOf, type Snapshot } from "../../toolsnapshot.js";
import { listUpstreamTools } from "../discover.js";
import { clean, CliError, findUpstream, requireManifest, updateManifest, type Context } from "../lib.js";
import { formatDiff, hints } from "../refresh.js";

export const usage = "mcpctl allow <name> [tool|prefix*...] [--allow-readonly] [--strict|--no-strict]    make tools visible (and mark them reviewed)";

export async function run(argv: string[], ctx: Context): Promise<void> {
  const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: { "allow-readonly": { type: "boolean" }, strict: { type: "boolean" }, "no-strict": { type: "boolean" } } });
  const [name, ...wanted] = positionals;
  const readonly = values["allow-readonly"] ?? false;
  if (!name || (!wanted.length && !readonly && !values.strict && !values["no-strict"])) throw new CliError(`usage: ${usage}`);
  if (values.strict && values["no-strict"]) throw new CliError("choose one of --strict and --no-strict");
  const target = findUpstream(ctx, name);
  const file = requireManifest(target);
  const tools = await listUpstreamTools(target.upstream);
  const snapshot = snapshotOf(tools);
  const names = Object.keys(snapshot);

  // Everything asked for must exist now: a typo, or a pattern that only matches future tools, writes nothing.
  const unknown = wanted.filter((w) => !names.some((n) => matchesPattern(w, n)));
  if (unknown.length) throw new CliError(`the upstream has no tool matching: ${unknown.join(", ")}. Nothing was changed`);

  const reviewed = new Set<string>(), skipped: string[] = [], blocked: string[] = [];
  let narrowed = false, untouched = false;
  let previous: Snapshot | undefined;
  const upstream = updateManifest(file, (m) => {
    previous = m.snapshot;
    m.snapshot = snapshot;
    const policy = { ...(m.tools ?? {}) };
    const allow = [...(policy.allow ?? [])];
    const deny = (policy.deny ?? []).filter((d) => !wanted.includes(d));
    const approved = new Map(Object.entries(m.approved ?? {}));
    const denied = (n: string) => deny.some((d) => matchesPattern(d, n));
    const add = (entry: string) => { if (!allow.includes(entry)) allow.push(entry); };

    for (const w of wanted) {
      add(w);
      for (const n of names.filter((x) => matchesPattern(w, x))) {
        if (denied(n)) blocked.push(n);
        else { approved.set(n, snapshot[n]); reviewed.add(n); }
      }
    }
    if (readonly) {
      for (const t of tools) {
        const n = t.name;
        if (t.annotations?.readOnlyHint !== true || t.annotations?.destructiveHint === true || reviewed.has(n)) continue;
        // The upstream picks its names: one ending in * would be read as a pattern and allow far more.
        if (n.includes("*")) skipped.push(`${clean(n)} (name contains *)`);
        else if (denied(n)) skipped.push(`${clean(n)} (denied)`);
        else if (approved.has(n) && approved.get(n) !== snapshot[n]) skipped.push(`${clean(n)} (changed since allowed; name it to accept)`);
        else { if (!allow.some((p) => matchesPattern(p, n))) add(n); approved.set(n, snapshot[n]); reviewed.add(n); }
      }
    }
    if (wanted.length || reviewed.size) {
      narrowed = !policy.allow;
      policy.allow = allow;
      if (policy.deny) policy.deny = deny;
      m.approved = Object.fromEntries(approved);
    } else untouched = readonly;
    if (values.strict) policy.strict = true;
    if (values["no-strict"]) delete policy.strict;
    if (Object.keys(policy).length) m.tools = policy;
  });

  // This command refreshes the snapshot, so report what changed here or it would go unnoticed.
  const diff = diffSnapshots(previous, snapshot);
  const flagged = names.filter((n) => changedSinceAllowed(upstream, n));
  if ((!diff.first && diff.added.length + diff.removed.length + diff.changed.length) || flagged.length) {
    for (const line of formatDiff({ target, upstream, tools, diff, flagged })) ctx.out(line);
  }
  if (reviewed.size) {
    ctx.out(`Allowed in ${name}:`);
    for (const t of tools) if (reviewed.has(t.name)) ctx.out(`  ${clean(t.name, 128)}  ${hints(t)}`.trimEnd() + (t.description ? `\n      ${clean(t.description, 160)}` : ""));
  }
  if (untouched) ctx.out("No tool qualifies as read-only: the allow list was not changed.");
  if (readonly) ctx.out("read-only is the upstream's own claim (readOnlyHint): check the list above.");
  if (skipped.length) ctx.out(`Skipped: ${skipped.join(", ")}`);
  if (blocked.length) ctx.out(`Still hidden by a deny pattern: ${blocked.map((n) => clean(n)).join(", ")}`);
  for (const w of wanted) if (w.endsWith("*")) ctx.out(`Note: '${w}' also allows future tools that match it${upstream.tools?.strict ? ", which strict mode keeps hidden until reviewed" : ""}.`);
  if (narrowed) ctx.out("There was no allow list before: only the tools now listed are visible (default deny from here on).");
  if (upstream.tools?.strict) {
    const held = names.filter((n) => !upstreamToolAllowed(upstream, n) && upstreamToolAllowed({ ...upstream, tools: { ...upstream.tools, strict: false } }, n));
    ctx.out(`Strict mode on: a tool is hidden unless it was reviewed and is unchanged.${held.length ? ` Hidden for that reason: ${held.map((n) => clean(n)).join(", ")}` : ""}`);
  }
  ctx.out(`${names.filter((n) => upstreamToolAllowed(upstream, n)).length} of ${names.length} tool(s) visible.`);
}
