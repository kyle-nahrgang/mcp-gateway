import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

export interface ToolPolicy {
  /** If set, only these tools are visible and callable. A trailing * matches a prefix. */
  allow?: string[];
  /** These tools are hidden and blocked. A trailing * matches a prefix. Deny wins over allow. */
  deny?: string[];
  /** Manifests only: also hide every tool that was never reviewed or changed since (see `approved`). */
  strict?: boolean;
}

export interface UpstreamConfig {
  /** Local MCP endpoint, e.g. http://127.0.0.1:8091/mcp?agent=claude-cloud. Must be loopback or tailnet. */
  url: string;
  tools?: ToolPolicy;
  /** Extra headers sent to the upstream (for example its own bearer token). Never sent to Claude. */
  headers?: Record<string, string>;
  title?: string;
  /**
   * Ask the person for credentials during sign-in (after Google). They are stored encrypted, tied to the
   * connector's tokens, deleted when the connector is disconnected, and passed to the upstream on loopback
   * in the x-upstream-credentials header (base64url JSON of field name -> value).
   */
  credentials?: { title: string; help?: string; fields: { name: string; label: string; secret?: boolean }[] };
  /** Manifests only, written by mcpctl. Tool name -> definition hash, as last listed by the upstream. */
  snapshot?: Record<string, string>;
  /** Manifests only, written by mcpctl. Tool name -> definition hash at the time it was allowed. */
  approved?: Record<string, string>;
}

export interface Config {
  /** Public origin, no trailing slash, e.g. https://your-host.your-tailnet.ts.net */
  publicUrl: string;
  port: number;
  host: string;
  dataDir: string;
  google: { clientId: string; clientSecret: string; authUrl?: string; tokenUrl?: string };
  /** Only these Google accounts can sign in. Lowercase. Kept in config.json, never in git. */
  allowedEmails: string[];
  allowedRedirectUris: string[];
  accessTokenTtlSec: number;
  refreshTokenTtlSec: number;
  /** Inline upstreams. Still supported; a manifest in `upstreamsDir` with the same name replaces the entry. */
  upstreams: Record<string, UpstreamConfig>;
  /** Directory of `<name>.json` manifests, watched and hot-reloaded. Default: `upstreams.d` next to config.json. */
  upstreamsDir?: string;
}

export const DEFAULT_REDIRECTS = ["https://claude.ai/api/mcp/auth_callback"];

const NAME = /^[a-z0-9][a-z0-9-]{0,30}$/;

export function parseConfig(raw: unknown): Config {
  const c = raw as Partial<Config>;
  const fail = (m: string): never => { throw new Error(`config: ${m}`); };
  if (!c.publicUrl || !/^https?:\/\//.test(c.publicUrl) || c.publicUrl.endsWith("/")) fail("publicUrl must be an origin without trailing slash");
  if (!c.google?.clientId || !c.google?.clientSecret) fail("google.clientId and google.clientSecret are required");
  if (!c.allowedEmails?.length) fail("allowedEmails must list at least one account");
  if (!c.dataDir) fail("dataDir is required");
  const upstreams = c.upstreams ?? {};
  for (const [name, u] of Object.entries(upstreams)) validateUpstream(name, u, `config: upstream '${name}'`);
  if (c.upstreamsDir !== undefined && (typeof c.upstreamsDir !== "string" || !c.upstreamsDir)) fail("upstreamsDir must be a path");
  return {
    publicUrl: c.publicUrl!,
    port: c.port ?? 8092,
    host: c.host ?? "127.0.0.1",
    dataDir: c.dataDir!,
    google: c.google as Config["google"],
    allowedEmails: c.allowedEmails!.map((e) => e.toLowerCase()),
    allowedRedirectUris: c.allowedRedirectUris ?? DEFAULT_REDIRECTS,
    accessTokenTtlSec: c.accessTokenTtlSec ?? 3600,
    refreshTokenTtlSec: c.refreshTokenTtlSec ?? 60 * 60 * 24 * 30,
    upstreams,
    upstreamsDir: c.upstreamsDir,
  };
}

/** Fields the management CLI writes and reads; the gateway only checks their type. */
const RESERVED = { source: "string", run: "string", port: "number", envFile: "string", unit: "string" } as const;
const MANIFEST_FIELDS = new Set(["name", "title", "url", "tools", "headers", "credentials", "snapshot", "approved", "http", "install", "autoOk", ...Object.keys(RESERVED)]);

/**
 * Check one upstream (from config.json or from a manifest) and throw an Error whose message starts with `where`
 * and names the field. The loopback/tailnet guard lives here, so every way of defining an upstream goes through it.
 */
export function validateUpstream(name: string, raw: unknown, where: string, strict = false): UpstreamConfig {
  const fail = (m: string): never => { throw new Error(`${where}: ${m}`); };
  if (!NAME.test(name)) fail(`name '${name}' must be lowercase letters, digits and dashes`);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return fail("must be a JSON object");
  const u = raw as Record<string, unknown>;
  if (strict) for (const k of Object.keys(u)) if (!MANIFEST_FIELDS.has(k)) fail(`unknown field '${k}'`);
  if (typeof u.url !== "string" || !u.url) fail("url is required");
  let url: URL;
  try { url = new URL(u.url as string); } catch { return fail("url is not a valid URL"); }
  if (url.protocol !== "http:" && url.protocol !== "https:") fail("url must be http or https");
  if (!isLocalHost(url.hostname)) fail(`url must be a loopback or tailnet address, not ${url.hostname}`);
  if (u.title !== undefined && typeof u.title !== "string") fail("title must be a string");
  const strings = (v: unknown) => Array.isArray(v) && v.every((x) => typeof x === "string");
  if (u.tools !== undefined) {
    const t = u.tools as Record<string, unknown>;
    if (!t || typeof t !== "object" || Array.isArray(t)) fail("tools must be an object with allow and/or deny");
    for (const k of Object.keys(t)) if (k !== "allow" && k !== "deny" && !(strict && k === "strict")) fail(`tools has unknown field '${k}'`);
    if (t.strict !== undefined && typeof t.strict !== "boolean") fail("tools.strict must be true or false");
    for (const k of ["allow", "deny"]) if (t[k] !== undefined && !strings(t[k])) fail(`tools.${k} must be a list of strings`);
  }
  for (const k of ["snapshot", "approved"]) {
    const v = u[k];
    if (v !== undefined && (!strict || !v || typeof v !== "object" || Array.isArray(v) || !Object.values(v).every((x) => typeof x === "string"))) fail(`${k} must map tool names to hashes, in a manifest`);
  }
  if (u.headers !== undefined) {
    const h = u.headers as Record<string, unknown>;
    if (!h || typeof h !== "object" || Array.isArray(h) || !Object.values(h).every((v) => typeof v === "string")) fail("headers must map names to strings");
  }
  if (u.credentials !== undefined) {
    const c = u.credentials as { title?: unknown; fields?: unknown };
    if (!c || typeof c !== "object" || typeof c.title !== "string") fail("credentials.title is required");
    if (!Array.isArray(c.fields) || !c.fields.length) fail("credentials needs at least one field");
    for (const f of c.fields as { name?: unknown; label?: unknown }[]) {
      if (typeof f?.name !== "string" || !/^[a-z][a-z0-9_]{0,30}$/.test(f.name)) fail(`credential field '${String(f?.name)}' must be lowercase letters, digits and underscores`);
      if (typeof f.label !== "string") fail(`credential field '${f.name}' needs a label`);
    }
  }
  if (strict) for (const [k, type] of Object.entries(RESERVED)) if (u[k] !== undefined && typeof u[k] !== type) fail(`${k} must be a ${type}`);
  if (strict && u.http !== undefined && typeof u.http !== "boolean") fail("http must be true or false");
  if (strict && u.autoOk !== undefined && typeof u.autoOk !== "boolean") fail("autoOk must be true or false");
  if (strict && u.install !== undefined && !strings(u.install)) fail("install must be a list of strings");
  return { url: u.url as string, title: u.title as string | undefined, tools: u.tools as ToolPolicy | undefined, headers: u.headers as Record<string, string> | undefined, credentials: u.credentials as UpstreamConfig["credentials"], snapshot: u.snapshot as UpstreamConfig["snapshot"], approved: u.approved as UpstreamConfig["approved"] };
}

/** Parse a manifest file's text. The name comes from the file name; a `name` field, if present, must agree. */
export function parseManifest(file: string, text: string): { name: string; upstream: UpstreamConfig } {
  const name = file.replace(/\.json$/, "");
  let raw: unknown;
  try { raw = JSON.parse(text); } catch (e) { throw new Error(`${file}: not valid JSON (${e instanceof Error ? e.message : "parse error"})`); }
  const declared = (raw as { name?: unknown } | null)?.name;
  if (declared !== undefined && declared !== name) throw new Error(`${file}: name '${String(declared)}' must match the file name '${name}'`);
  return { name, upstream: validateUpstream(name, raw, file, true) };
}

export function isLocalHost(h: string): boolean {
  return h === "localhost" || h === "::1" || h === "[::1]" || /^127\./.test(h) || /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(h) || h.endsWith(".ts.net");
}

export function loadConfig(path: string): Config {
  const cfg = parseConfig(JSON.parse(readFileSync(path, "utf8")));
  cfg.upstreamsDir = resolve(dirname(path), cfg.upstreamsDir ?? "upstreams.d");
  return cfg;
}

export function matchesPattern(pattern: string, tool: string): boolean {
  return pattern.endsWith("*") ? tool.startsWith(pattern.slice(0, -1)) : pattern === tool;
}

/** True when the tool was allowed with one definition and the upstream now lists another. */
export function changedSinceAllowed(u: UpstreamConfig, tool: string): boolean {
  const { snapshot, approved } = u;
  return !!snapshot && !!approved && Object.hasOwn(snapshot, tool) && Object.hasOwn(approved, tool) && snapshot[tool] !== approved[tool];
}

/**
 * What the gateway enforces: the allow/deny policy and, in strict mode, only tools whose last listed
 * definition is the one that was allowed.
 */
export function upstreamToolAllowed(u: UpstreamConfig, tool: string): boolean {
  if (!toolAllowed(u.tools, tool)) return false;
  if (!u.tools?.strict) return true;
  return Object.hasOwn(u.approved ?? {}, tool) && Object.hasOwn(u.snapshot ?? {}, tool) && u.approved![tool] === u.snapshot![tool];
}

export function toolAllowed(policy: ToolPolicy | undefined, tool: string): boolean {
  const match = (list: string[]) => list.some((p) => matchesPattern(p, tool));
  if (policy?.deny && match(policy.deny)) return false;
  if (policy?.allow && !match(policy.allow)) return false;
  return true;
}
