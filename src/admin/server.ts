// The admin pages. A process of its own, never part of the public gateway: it listens on loopback and is meant
// to be reached only through `tailscale serve`, which says who is asking. It runs the same code as mcpctl.
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { appendFileSync, mkdirSync } from "node:fs";
import http from "node:http";
import { join } from "node:path";
import { changedSinceAllowed, upstreamToolAllowed } from "../config.js";
import * as add from "../mcpctl/commands/add.js";
import * as doctor from "../mcpctl/commands/doctor.js";
import * as remove from "../mcpctl/commands/remove.js";
import * as rollback from "../mcpctl/commands/rollback.js";
import * as update from "../mcpctl/commands/update.js";
import { listUpstreamTools } from "../mcpctl/discover.js";
import { unitState, waitAnswer } from "../mcpctl/install.js";
import { clean, CliError, createContext, findUpstream, updateManifest, type Context } from "../mcpctl/lib.js";
import { installedVersion, loadManaged, short, Unmanaged, upstreamNames, type Managed } from "../mcpctl/managed.js";
import { hints } from "../mcpctl/refresh.js";
import { realExec, settings, type Exec } from "../mcpctl/system.js";
import { snapshotOf } from "../toolsnapshot.js";
import { editEnv, envKeys } from "./envfile.js";
import { addPage, detailPage, esc, listPage, page, SCRIPT_HASH, type Detail, type Flash, type Row } from "./pages.js";

export interface AdminOptions {
  port: number;
  /** The address people open, e.g. https://host.tailnet.ts.net:8445. Host and Origin must match it. */
  origin: string;
  /** Tailscale logins that may use the pages. */
  users: string[];
  env?: NodeJS.ProcessEnv;
  exec?: Exec;
  log?: (line: string) => void;
}

const NAME = /^[a-z0-9][a-z0-9-]{0,30}$/;
const MAX_BODY = 64 * 1024;
const HEADERS = {
  "content-type": "text/html; charset=utf-8",
  "content-security-policy": `default-src 'none'; script-src ${SCRIPT_HASH}; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`,
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
  "referrer-policy": "same-origin",
};

class Refused extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

export async function startAdmin(opts: AdminOptions): Promise<{ port: number; close: () => Promise<void> }> {
  const origin = new URL(opts.origin).origin;
  const host = new URL(origin).host;
  const users = new Set(opts.users.map((u) => u.toLowerCase()));
  if (!users.size) throw new Error("admin: list at least one Tailscale login in users");
  const env = opts.env ?? process.env;
  const base = opts.exec ?? realExec;
  const log = opts.log ?? ((l: string) => console.error(l));
  const secret = randomBytes(32);
  const token = (user: string) => createHmac("sha256", secret).update(user).digest("hex");
  let busy: string | undefined;
  // What the last changes printed, shown once on the page each one returns to.
  const flashes = new Map<string, Flash>();
  const goTo = (path: string, flash: Flash): { location: string } => {
    const id = randomBytes(9).toString("base64url");
    flashes.set(id, flash);
    if (flashes.size > 20) flashes.delete(flashes.keys().next().value!);
    return { location: `${path}?done=${id}` };
  };

  /** A context whose command output is collected for the result page. */
  function context(out: string[]): Context {
    const exec: Exec = async (cmd, args, o) => {
      const r = await base(cmd, args, { ...o, capture: true, env: o?.env ?? env });
      if (r.code !== 0 && !o?.capture) out.push(clean(r.stderr || r.stdout, 2000)); // an install step failed: say why
      return r;
    };
    return createContext(env, (l) => out.push(l), exec);
  }

  const managedOrWhy = (ctx: Context, name: string): { m?: Managed; why?: string } => {
    try { return { m: loadManaged(ctx, name) }; }
    catch (e) { return { why: e instanceof Unmanaged ? e.why : clean((e as Error).message, 300) }; }
  };

  async function rows(ctx: Context): Promise<Row[]> {
    const result: Row[] = [];
    for (const name of upstreamNames(ctx.config()).names) {
      try {
        const { upstream } = findUpstream(ctx, name);
        const { m } = managedOrWhy(ctx, name);
        const listed = Object.keys(upstream.snapshot ?? {});
        result.push({
          name,
          state: m ? await unitState(ctx, m.unit) : "not managed",
          version: m ? await installedVersion(ctx, m.source, m.dir).then((v) => short(m.source, v), () => "?") : "",
          tools: upstream.snapshot ? `${listed.filter((t) => upstreamToolAllowed(upstream, t)).length} of ${listed.length}` : "",
          source: m ? String(m.manifest.source) : "",
        });
      } catch (e) {
        result.push({ name, state: "invalid", version: "", tools: "", source: clean((e as Error).message, 200) });
      }
    }
    return result;
  }

  async function detail(ctx: Context, name: string): Promise<Detail> {
    const { upstream } = findUpstream(ctx, name);
    const { m, why } = managedOrWhy(ctx, name);
    const d: Detail = { name, connector: `${ctx.config().publicUrl}/${name}/mcp`, managed: !!m, why, keys: [] };
    if (m) {
      d.state = await unitState(ctx, m.unit);
      d.version = await installedVersion(ctx, m.source, m.dir).then((v) => short(m.source, v), () => "?");
      d.source = String(m.manifest.source);
      if (typeof m.manifest.envFile === "string") { d.envFile = m.manifest.envFile; d.keys = envKeys(m.manifest.envFile); }
    }
    try {
      const tools = await listUpstreamTools(upstream);
      const snapshot = snapshotOf(tools);
      const now = { ...upstream, snapshot };
      d.tools = tools.map((t) => ({ name: t.name, hash: snapshot[t.name], shown: upstreamToolAllowed(upstream, t.name), hints: hints(t), description: clean(t.description, 220), changed: changedSinceAllowed(now, t.name) }));
    } catch { d.toolsError = "The server does not answer, so its tools cannot be listed. If it needs keys, enter them above and save."; }
    return d;
  }

  /** Show exactly the checked tools, as they were on the page the person looked at. */
  async function saveTools(ctx: Context, name: string, checked: string[]): Promise<void> {
    const m = loadManaged(ctx, name);
    const snapshot = snapshotOf(await listUpstreamTools(m.upstream));
    const allow: string[] = [];
    for (const entry of checked) {
      const space = entry.indexOf(" ");
      const hash = entry.slice(0, space), tool = entry.slice(space + 1);
      if (!Object.hasOwn(snapshot, tool) || snapshot[tool] !== hash) ctx.out(`Not allowed: ${clean(tool)} changed or vanished since you opened the page. Look again.`);
      else if (tool.includes("*")) ctx.out(`Not allowed: ${clean(tool)} has a * in its name, which would match other tools.`);
      else allow.push(tool);
    }
    updateManifest(m.file, (x) => {
      x.snapshot = snapshot;
      x.tools = { ...(x.tools ?? {}), allow, ...(x.tools?.deny ? { deny: x.tools.deny.filter((d) => !allow.includes(d)) } : {}) };
      x.approved = Object.fromEntries(allow.map((t) => [t, snapshot[t]]));
    });
    ctx.out(`${allow.length} of ${Object.keys(snapshot).length} tool(s) visible.`);
  }

  async function restart(ctx: Context, m: Managed): Promise<void> {
    const r = await ctx.exec(settings(ctx.env).systemctl, ["--user", "restart", m.unit], { capture: true });
    if (r.code !== 0) throw new CliError(`could not restart ${m.unit}: ${clean(r.stderr || r.stdout, 300)}`);
    const { answered, why } = await waitAnswer(ctx, m.upstream, m.unit);
    if (!answered) throw new CliError(`${m.unit} restarted but does not answer: ${clean(why, 300)}`);
    ctx.out(`${m.unit} restarted and answers.`);
  }

  async function saveKeys(ctx: Context, name: string, body: URLSearchParams): Promise<void> {
    const m = loadManaged(ctx, name);
    const file = m.manifest.envFile;
    if (typeof file !== "string") throw new CliError(`'${name}' has no keys file`);
    const set = new Map<string, string>();
    const drop = new Set<string>();
    for (const [field, value] of body) {
      if (field.startsWith("value:") && value) set.set(field.slice(6), value);
      if (field.startsWith("remove:")) drop.add(field.slice(7));
    }
    for (let i = 0; i < 3; i++) {
      const key = body.get(`newkey${i}`)?.trim();
      if (key) set.set(key, body.get(`newvalue${i}`) ?? "");
    }
    for (const key of drop) set.delete(key);
    editEnv(file, set, drop);
    ctx.out(`Saved ${set.size} value(s), removed ${drop.size}.`);
    // An install that failed for want of keys never recorded its tools: finish it.
    if (!m.upstream.snapshot) await add.run([name], ctx);
    else await restart(ctx, m);
  }

  const addArgs = (body: URLSearchParams): string[] => {
    const get = (k: string) => body.get(k)?.trim() ?? "";
    if (!body.has("trust")) throw new CliError("confirm that you trust the code");
    const name = get("name"), source = get("source"), run = get("run");
    if (!NAME.test(name)) throw new CliError("the name takes lowercase letters, digits and dashes");
    if (!source || !run) throw new CliError("give the source and the start command");
    const taken = upstreamNames(context([]).config()).names;
    if (taken.includes(name)) throw new CliError(`'${name}' exists already`);
    // `--flag=value`, so that nothing typed here can be read as another flag.
    const isGit = /^(https?|ssh|git|file):|^\/|^-|@[^/]+:/.test(source);
    return [`--${isGit ? "git" : "npm"}=${source}`, `--run=${run}`,
      ...(get("ref") ? [`--ref=${get("ref")}`] : []), ...(body.has("http") ? ["--http"] : []), ...(get("install") ? [`--install=${get("install")}`] : []),
      ...get("keys").split(/[\s,]+/).filter(Boolean).map((k) => `--env-key=${k}`), "--", name];
  };

  function audit(ctx: Context, user: string, action: string, upstream: string, ok: boolean): void {
    // Names only: never a key, a value, a URL or a command.
    try { mkdirSync(ctx.config().dataDir, { recursive: true, mode: 0o700 }); appendFileSync(join(ctx.config().dataDir, "audit.log"), `${JSON.stringify({ ts: new Date().toISOString(), event: "admin", email: user, action, upstream, ok })}\n`, { mode: 0o600 }); }
    catch { log("admin: could not write the audit log"); }
  }

  const DONE: Record<string, string> = { add: "Installed", keys: "Keys saved", tools: "Tools saved", restart: "Restarted", update: "Update finished", rollback: "Rolled back", doctor: "All checks passed", remove: "Removed" };

  /** Run one change at a time, then return to the page it came from with what it printed. */
  async function change(user: string, action: string, name: string, work: (ctx: Context) => Promise<void>, back: string): Promise<{ location: string }> {
    if (busy) throw new Refused(409, `Still working on: ${busy}. Try again shortly.`);
    busy = `${action} ${name}`;
    const out: string[] = [];
    const ctx = context(out);
    let ok = true;
    try { await work(ctx); }
    catch (e) { ok = false; out.push(clean((e as Error).message, 1000)); }
    finally { busy = undefined; }
    audit(ctx, user, action, name, ok);
    // A failed install may have left nothing to go back to.
    const target = ok || upstreamNames(ctx.config()).names.includes(name) ? back : "/add";
    return goTo(target, { ok, message: ok ? DONE[action] : `${action} did not succeed`, output: out.join("\n") });
  }

  async function route(method: string, path: string, query: URLSearchParams, user: string, body: URLSearchParams): Promise<string | { location: string }> {
    if (method === "GET") {
      const id = query.get("done") ?? "";
      const flash = flashes.get(id);
      flashes.delete(id);
      if (path === "/") return listPage(await rows(context([])), flash);
      if (path === "/add") return addPage(token(user), flash);
      const name = /^\/mcp\/([^/]+)$/.exec(path)?.[1];
      if (name && NAME.test(name) && upstreamNames(context([]).config()).names.includes(name)) return detailPage(await detail(context([]), name), token(user), flash);
      throw new Refused(404, "No such page.");
    }
    if (path === "/add") {
      let args: string[];
      try { args = addArgs(body); } catch (e) { return goTo("/add", { ok: false, message: clean((e as Error).message, 400), output: "" }); }
      const name = args.at(-1)!;
      return change(user, "add", name, (ctx) => add.run(args, ctx), `/mcp/${name}`);
    }
    const m = /^\/mcp\/([^/]+)\/(keys|tools|restart|update|rollback|remove|doctor)$/.exec(path);
    if (!m || !NAME.test(m[1]) || !upstreamNames(context([]).config()).names.includes(m[1])) throw new Refused(404, "No such page.");
    const [, name, verb] = m;
    const back = `/mcp/${name}`;
    switch (verb) {
      case "keys": return change(user, verb, name, (ctx) => saveKeys(ctx, name, body), back);
      case "tools": return change(user, verb, name, (ctx) => saveTools(ctx, name, body.getAll("tool")), back);
      case "restart": return change(user, verb, name, (ctx) => restart(ctx, loadManaged(ctx, name)), back);
      case "update": return change(user, verb, name, (ctx) => update.run([name], ctx), back);
      case "rollback": return change(user, verb, name, (ctx) => rollback.run([name], ctx), back);
      case "doctor": return change(user, verb, name, (ctx) => doctor.run([name], ctx), back);
      default:
        if (body.get("confirm") !== name) return goTo(back, { ok: false, message: "The name did not match; nothing was removed.", output: "" });
        return change(user, verb, name, (ctx) => remove.run([name, ...(body.has("deleteEnv") ? ["--delete-env"] : [])], ctx), "/");
    }
  }

  async function readBody(req: http.IncomingMessage): Promise<URLSearchParams> {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const c of req) {
      size += (c as Buffer).length;
      if (size > MAX_BODY) throw new Refused(413, "Too large.");
      chunks.push(c as Buffer);
    }
    return new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
  }

  const server = http.createServer(async (req, res) => {
    const send = (status: number, html: string) => { res.writeHead(status, HEADERS).end(html); };
    try {
      // Host stops DNS rebinding. Funnel marks what it forwards: this must never be public.
      if (req.headers.host !== host || req.headers["tailscale-funnel-request"] !== undefined) throw new Refused(403, "Not available here.");
      const user = String(req.headers["tailscale-user-login"] ?? "").toLowerCase();
      if (!users.has(user)) throw new Refused(403, "Your Tailscale login may not manage this gateway.");
      const method = req.method ?? "GET";
      if (method !== "GET" && method !== "POST") throw new Refused(405, "Not allowed.");
      let body = new URLSearchParams();
      if (method === "POST") {
        if (req.headers.origin !== origin) throw new Refused(403, "This form was not sent from these pages.");
        body = await readBody(req);
        const given = Buffer.from(body.get("csrf") ?? ""), wanted = Buffer.from(token(user));
        if (given.length !== wanted.length || !timingSafeEqual(given, wanted)) throw new Refused(403, "This page is out of date. Open it again.");
      }
      const url = new URL(req.url ?? "/", origin);
      const result = await route(method, (req.url ?? "/").split("?")[0], url.searchParams, user, body);
      if (typeof result === "string") send(200, result);
      else res.writeHead(303, { location: result.location, "cache-control": "no-store" }).end();
    } catch (e) {
      if (e instanceof Refused) return send(e.status, page("Sorry", `<p>${esc(e.message)}</p>`));
      log(`admin: ${clean((e as Error).message, 300)}`);
      send(500, page("Sorry", "<p>Something went wrong. The service log on the gateway host says more.</p>"));
    }
  });
  server.requestTimeout = 0; // installs take minutes
  await new Promise<void>((ok, fail) => { server.once("error", fail); server.listen(opts.port, "127.0.0.1", ok); });
  const port = (server.address() as { port: number }).port;
  return { port, close: () => new Promise<void>((ok) => { server.closeAllConnections(); server.close(() => ok()); }) };
}
