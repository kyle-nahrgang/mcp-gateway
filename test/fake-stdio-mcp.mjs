// Tiny stdio MCP used by runner.test.ts. whoami reports pid and FAKE_SECRET; bump counts per process.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
const s = new McpServer({ name: "fake", version: "1" });
let n = 0;
s.registerTool("whoami", { description: "pid and env" }, async () => ({ content: [{ type: "text", text: JSON.stringify({ pid: process.pid, secret: process.env.FAKE_SECRET ?? null, leaked: process.env.NOT_PASSED ?? null }) }] }));
s.registerTool("bump", { description: "per-child counter" }, async () => ({ content: [{ type: "text", text: String(++n) }] }));
await s.connect(new StdioServerTransport());
