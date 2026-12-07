import http from "node:http";
import type { AddressInfo } from "node:net";
import { randomUUID } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { StdioClientTransport, getDefaultEnvironment } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";

export interface RunnerOptions {
  /** The stdio MCP to run, e.g. "node" with args ["src/server.js"]. */
  command: string;
  args?: string[];
  cwd?: string;
  /** Loopback port to serve on. 0 picks a free one. */
  port: number;
  /** Path to a KEY=VALUE file passed to the child as environment. Read again for every new session. Keep it mode 600. */
  envFile?: string;
  /** A session with no traffic for this long is closed and its child stopped. Default 30 minutes. */
  idleMs?: number;
  /** New sessions are refused (503) beyond this many live children. Default 8. */
  maxSessions?: number;
  /** Where one-line status messages go (never environment values). Default: stderr. */
  log?: (line: string) => void;
}

export interface Runner {
  port: number;
  sessions: () => number;
  close: () => Promise<void>;
}

/** KEY=VALUE lines; split on the first "=", optional surrounding quotes; "#" lines are comments. */
export function parseEnvFile(text: string): Record<string, string> {
  const v: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim() || line.trimStart().startsWith("#") || !line.includes("=")) continue;
    const i = line.indexOf("=");
    let val = line.slice(i + 1).trim();
    if (val.length > 1 && (val[0] === '"' || val[0] === "'") && val.at(-1) === val[0]) val = val.slice(1, -1);
    const key = line.slice(0, i).trim().replace(/^export\s+/, "");
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) v[key] = val;
  }
  return v;
}

interface Session { transport: StreamableHTTPServerTransport; child: StdioClientTransport; last: number; pending: Set<string | number> }

const MAX_BODY = 4 * 1024 * 1024;
const LOCAL_HOST = /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/;
const rpcError = (res: http.ServerResponse, status: number, code: number, message: string) => {
  if (!res.headersSent) res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code, message } }));
};

/**
 * Serve one stdio MCP command as streamable HTTP on 127.0.0.1.
 * Each MCP session gets its own child process, so per-user state in the child (a logged-in client, a cache)
 * never leaks between sessions; the child dies with its session.
 */
export async function startRunner(opts: RunnerOptions): Promise<Runner> {
  const log = opts.log ?? ((l: string) => console.error(l));
  const idleMs = opts.idleMs ?? 30 * 60_000;
  const maxSessions = opts.maxSessions ?? 8;
  const sessions = new Map<string, Session>();

  const childEnv = (): Record<string, string> => {
    const env = getDefaultEnvironment();
    if (opts.envFile) {
      let text: string;
      try {
        if (statSync(opts.envFile).mode & 0o077) log(`runner: warning: ${opts.envFile} is readable by group or others; chmod 600 it`);
        text = readFileSync(opts.envFile, "utf8");
      } catch (e) { throw new Error(`cannot read env file ${opts.envFile}: ${(e as NodeJS.ErrnoException).code ?? "error"}`); }
      Object.assign(env, parseEnvFile(text));
    }
    return env;
  };

  const drop = (sid: string | undefined) => {
    const s = sid ? sessions.get(sid) : undefined;
    if (!s || !sid) return;
    sessions.delete(sid);
    s.child.close().catch(() => {});
    s.transport.close().catch(() => {});
  };

  async function createSession(): Promise<Session> {
    const child = new StdioClientTransport({ command: opts.command, args: opts.args ?? [], cwd: opts.cwd, env: childEnv(), stderr: "inherit" });
    let sid: string | undefined;
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: (id) => { sid = id; sessions.set(id, s); },
    });
    const s: Session = { transport, child, last: Date.now(), pending: new Set() };
    // Pass JSON-RPC messages through untouched in both directions; ids are the caller's own.
    transport.onmessage = (m: JSONRPCMessage) => {
      if ("method" in m && "id" in m && m.id !== undefined) s.pending.add(m.id);
      child.send(m).catch((e) => log(`runner: child write failed: ${e.message}`));
    };
    child.onmessage = (m: JSONRPCMessage) => {
      if (!("method" in m) && "id" in m) s.pending.delete(m.id as string | number);
      transport.send(m).catch(() => {});
    };
    child.onerror = (e) => log(`runner: child error: ${e.message}`);
    // If the child dies mid-request, answer what it owed so callers fail fast instead of waiting for a timeout.
    child.onclose = () => {
      const owed = [...s.pending]; s.pending.clear();
      Promise.all(owed.map((id) => transport.send({ jsonrpc: "2.0", id, error: { code: -32603, message: "The MCP process exited" } }).catch(() => {}))).finally(() => drop(sid));
    };
    transport.onclose = () => drop(sid);
    await child.start();
    await transport.start();
    return s;
  }

  const readBody = async (req: http.IncomingMessage): Promise<unknown> => {
    const chunks: Buffer[] = []; let n = 0;
    for await (const c of req) { n += (c as Buffer).length; if (n > MAX_BODY) throw new Error("too large"); chunks.push(c as Buffer); }
    return chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : undefined;
  };

  const server = http.createServer(async (req, res) => {
    try {
      if (!LOCAL_HOST.test(req.headers.host ?? "")) { res.writeHead(403).end(); return; } // DNS-rebinding guard
      const path = (req.url ?? "").split("?")[0];
      if (path === "/healthz" && req.method === "GET") { res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, sessions: sessions.size })); return; }
      if (path !== "/mcp") { res.writeHead(404).end(); return; }
      const sid = req.headers["mcp-session-id"] as string | undefined;
      if (sid) {
        const s = sessions.get(sid);
        if (!s) { rpcError(res, 404, -32001, "Unknown session"); return; }
        s.last = Date.now();
        let body: unknown;
        if (req.method === "POST") { try { body = await readBody(req); } catch { rpcError(res, 400, -32700, "Parse error"); return; } }
        await s.transport.handleRequest(req, res, body);
        return;
      }
      if (req.method !== "POST") { rpcError(res, 400, -32000, "Missing mcp-session-id"); return; }
      let body: unknown;
      try { body = await readBody(req); } catch { rpcError(res, 400, -32700, "Parse error"); return; }
      if ((body as { method?: string } | undefined)?.method !== "initialize") { rpcError(res, 400, -32000, "Send initialize first"); return; }
      if (sessions.size >= maxSessions) { rpcError(res, 503, -32000, "Too many sessions"); return; }
      let s: Session;
      try { s = await createSession(); } catch (e) { log(`runner: cannot start child: ${(e as Error).message}`); rpcError(res, 502, -32000, "Cannot start the MCP process"); return; }
      await s.transport.handleRequest(req, res, body);
    } catch (e) { log(`runner: request failed: ${(e as Error).message}`); rpcError(res, 500, -32603, "Internal error"); }
  });

  const reaper = setInterval(() => { for (const [id, s] of sessions) if (Date.now() - s.last > idleMs) drop(id); }, Math.min(60_000, Math.max(50, idleMs / 4)));
  reaper.unref();

  await new Promise<void>((ok, fail) => { server.once("error", fail); server.listen(opts.port, "127.0.0.1", ok); });
  const port = (server.address() as AddressInfo).port;
  log(`runner: ${opts.command} on 127.0.0.1:${port}`);
  return {
    port,
    sessions: () => sessions.size,
    close: async () => {
      clearInterval(reaper);
      for (const id of [...sessions.keys()]) drop(id);
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}
