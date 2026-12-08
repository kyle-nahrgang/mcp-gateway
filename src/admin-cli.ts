// Start the admin pages. Settings: admin.json next to config.json ({ "origin": ..., "users": [...], "port": ... }).
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { startAdmin } from "./admin/server.js";
import { createContext } from "./mcpctl/lib.js";

const file = process.env.ADMIN_CONFIG || join(dirname(createContext().configPath), "admin.json");
const cfg = JSON.parse(readFileSync(file, "utf8")) as { origin?: string; users?: string[]; port?: number };
if (!cfg.origin?.startsWith("https://") || !Array.isArray(cfg.users)) throw new Error(`${file}: needs "origin" (https) and "users"`);
const { port } = await startAdmin({ origin: cfg.origin, users: cfg.users, port: cfg.port ?? 8095 });
console.log(`mcp-admin on 127.0.0.1:${port}, for ${cfg.origin}`);
