import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { z } from "zod";
import type { UpstreamConfig } from "../config.js";
import type { ToolInfo } from "../toolsnapshot.js";
import { CliError } from "./lib.js";

// Loose on purpose: the SDK's own result schema drops fields it does not know, and those should count as changes.
const Page = z.looseObject({ tools: z.array(z.looseObject({ name: z.string() })), nextCursor: z.string().optional() });
const OPTS = { timeout: 15_000 };
const MAX_PAGES = 50;

/** Ask the upstream for its full tool list, directly on loopback or the tailnet (not through the gateway). */
export async function listUpstreamTools(upstream: UpstreamConfig): Promise<ToolInfo[]> {
  const transport = new StreamableHTTPClientTransport(new URL(upstream.url), {
    requestInit: { headers: upstream.headers ?? {} },
    // A redirect could carry the upstream's headers off the host the manifest was checked against.
    fetch: (url, init) => fetch(url, { ...init, redirect: "error" }),
  });
  const client = new Client({ name: "mcpctl", version: "0.1.0" });
  try {
    await client.connect(transport, OPTS);
    const tools: ToolInfo[] = [];
    let cursor: string | undefined;
    for (let page = 0; ; page++) {
      if (page >= MAX_PAGES) throw new Error(`more than ${MAX_PAGES} pages of tools`);
      const r = await client.request({ method: "tools/list", params: cursor ? { cursor } : {} }, Page, OPTS);
      tools.push(...(r.tools as ToolInfo[]));
      cursor = r.nextCursor;
      if (!cursor) return tools;
    }
  } catch (e) {
    const err = e as Error & { cause?: { message?: string } };
    const note = upstream.credentials ? " (this upstream takes per-user credentials, which mcpctl does not have)" : "";
    throw new CliError(`cannot list tools from the upstream: ${err.message}${err.cause?.message ? `: ${err.cause.message}` : ""}${note}`, { cause: e });
  } finally {
    await transport.terminateSession().catch(() => {}); // frees the session in a runner
    await client.close().catch(() => {});
  }
}
