import { createHash } from "node:crypto";

/** A tool as the upstream listed it. Unknown fields are kept so nothing is silently left out of the hash. */
export interface ToolInfo {
  name: string;
  title?: unknown;
  description?: unknown;
  inputSchema?: unknown;
  outputSchema?: unknown;
  annotations?: { readOnlyHint?: unknown; destructiveHint?: unknown; [k: string]: unknown };
  [k: string]: unknown;
}

/** Tool name -> hash of what the model sees and relies on. This is what a manifest stores. */
export type Snapshot = Record<string, string>;

const canonical = (v: unknown): unknown =>
  Array.isArray(v) ? v.map(canonical)
  : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, canonical((v as Record<string, unknown>)[k])]))
  : v;

/** Description, schemas, title and hints. Key order does not matter. */
export function hashTool(t: ToolInfo): string {
  const seen = { title: t.title, description: t.description, inputSchema: t.inputSchema, outputSchema: t.outputSchema, annotations: t.annotations };
  return createHash("sha256").update(JSON.stringify(canonical(seen))).digest("hex");
}

export function snapshotOf(tools: ToolInfo[]): Snapshot {
  const m = new Map<string, string>();
  for (const t of tools) {
    if (m.has(t.name)) throw new Error(`upstream lists the tool '${t.name}' twice`);
    m.set(t.name, hashTool(t));
  }
  return Object.fromEntries([...m].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

export interface SnapshotDiff {
  /** True when there was no earlier snapshot to compare with (every tool is then listed as added). */
  first: boolean;
  added: string[];
  removed: string[];
  changed: string[];
}

export function diffSnapshots(prev: Snapshot | undefined, next: Snapshot): SnapshotDiff {
  const had = (s: Snapshot, k: string) => Object.hasOwn(s, k);
  const old = prev ?? {};
  return {
    first: prev === undefined,
    added: Object.keys(next).filter((n) => !had(old, n)),
    removed: Object.keys(old).filter((n) => !had(next, n)),
    changed: Object.keys(next).filter((n) => had(old, n) && old[n] !== next[n]),
  };
}
