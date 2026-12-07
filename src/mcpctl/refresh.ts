import { changedSinceAllowed, upstreamToolAllowed, type UpstreamConfig } from "../config.js";
import { diffSnapshots, snapshotOf, type Snapshot, type SnapshotDiff, type ToolInfo } from "../toolsnapshot.js";
import { listUpstreamTools } from "./discover.js";
import { clean, findUpstream, updateManifest, type Target } from "./lib.js";
import type { Context } from "./lib.js";

export interface ToolReport {
  target: Target;
  /** The policy and snapshot as they stand after this check. */
  upstream: UpstreamConfig;
  tools: ToolInfo[];
  /** What the upstream lists now, compared with the stored snapshot. */
  diff: SnapshotDiff;
  /** Tools whose definition differs from the one that was allowed. */
  flagged: string[];
}

/**
 * Ask an upstream for its tools and compare with the manifest. With `save` the new snapshot is stored
 * (use it after an update); without it nothing is written (use it for a health check). Inline upstreams
 * from config.json are never written.
 */
export async function refreshTools(ctx: Context, name: string, opts: { save: boolean }): Promise<ToolReport> {
  const target = findUpstream(ctx, name);
  const tools = await listUpstreamTools(target.upstream);
  const next = snapshotOf(tools);
  let upstream = target.upstream;
  let previous: Snapshot | undefined = upstream.snapshot;
  if (opts.save && target.file) upstream = updateManifest(target.file, (m) => { previous = m.snapshot; m.snapshot = next; });
  else upstream = { ...upstream, snapshot: next };
  return { target, upstream, tools, diff: diffSnapshots(previous, next), flagged: tools.map((t) => t.name).filter((n) => changedSinceAllowed(upstream, n)) };
}

export const hints = (t: ToolInfo): string =>
  [t.annotations?.readOnlyHint === true && "read-only", t.annotations?.destructiveHint === true && "destructive"].filter(Boolean).map((h) => `[${h}]`).join(" ");

/** The lines to print for what changed; used by `tools`, and meant for `update` and `doctor`. */
export function formatDiff(r: ToolReport): string[] {
  const { diff, upstream, flagged } = r;
  const state = (n: string) => (upstreamToolAllowed(upstream, n) ? "visible" : "hidden");
  const lines: string[] = [];
  if (diff.first) lines.push(`First snapshot: ${diff.added.length} tool(s).`);
  else if (!diff.added.length && !diff.removed.length && !diff.changed.length) lines.push("No change since the last snapshot.");
  else {
    lines.push(`Since the last snapshot: ${diff.added.length} added, ${diff.removed.length} removed, ${diff.changed.length} changed.`);
    for (const n of diff.added) lines.push(`  + ${clean(n)} (${state(n)})`);
    for (const n of diff.removed) lines.push(`  - ${clean(n)}`);
    for (const n of diff.changed) lines.push(`  ~ ${clean(n)} (${state(n)})`);
  }
  if (flagged.length) {
    lines.push(`REVIEW: changed since allowed: ${flagged.map((n) => `${clean(n)} (${state(n)})`).join(", ")}`);
    lines.push(`  Accept with: mcpctl allow ${r.target.name} <tool>   Block with: mcpctl deny ${r.target.name} <tool>`);
  }
  if (!upstream.tools?.allow) lines.push("WARNING: no allow list, so every tool not denied is visible, including new ones. `mcpctl allow` switches to default deny.");
  return lines;
}
