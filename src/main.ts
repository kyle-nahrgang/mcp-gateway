import { loadConfig } from "./config.js";
import { buildApp } from "./app.js";

const path = process.env.GATEWAY_CONFIG ?? new URL("../../config.json", import.meta.url).pathname;
const cfg = loadConfig(path);
const { app, registry } = buildApp(cfg, { watch: true });
if (!registry.names().length) console.warn("mcp-gateway: no upstreams yet; add one to config.json or the upstreams directory");
app.listen(cfg.port, cfg.host, () => console.log(`mcp-gateway on ${cfg.host}:${cfg.port}, public ${cfg.publicUrl}, upstreams: ${registry.names().join(", ")}; manifests: ${cfg.upstreamsDir}`));
