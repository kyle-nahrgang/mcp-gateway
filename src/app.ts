import express from "express";
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { mcpAuthRouter } from "@modelcontextprotocol/sdk/server/auth/router.js";
import type { Config } from "./config.js";
import { Registry } from "./registry.js";
import { Store } from "./store.js";
import { GatewayProvider } from "./provider.js";
import { upstreamRouter } from "./proxy.js";
import type { Router } from "express";

export function buildApp(cfg: Config, opts: { fetchImpl?: typeof fetch; watch?: boolean; log?: (msg: string) => void } = {}) {
  const store = new Store(cfg.dataDir);
  const auditPath = join(cfg.dataDir, "audit.log");
  const audit = (e: Record<string, unknown>) => { try { appendFileSync(auditPath, JSON.stringify({ ts: new Date().toISOString(), ...e }) + "\n", { mode: 0o600 }); } catch { /* never block a request on logging */ } };
  const registry = new Registry(cfg.upstreams, {
    dir: cfg.upstreamsDir, log: opts.log,
    onRemoved: (names) => { for (const n of names) store.revokeResource(provider.resourceUrl(n)); },
    onChange: (r) => audit({ event: "upstreams_reload", added: r.added, changed: r.changed, removed: r.removed }),
  });
  const provider: GatewayProvider = new GatewayProvider(cfg, store, audit, registry);
  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", 1);
  app.get("/healthz", (_req, res) => { res.json({ ok: true }); });
  const issuer = new URL(cfg.publicUrl);
  app.use(mcpAuthRouter({ provider, issuerUrl: issuer, baseUrl: issuer, scopesSupported: ["mcp"], resourceName: "MCP gateway" }));
  app.get("/google/callback", provider.handleGoogleCallback);
  app.post("/credentials", express.urlencoded({ extended: false, limit: "16kb" }), provider.handleCredentials);
  // One router per upstream, built on first use and rebuilt when its manifest changes. A request for a name
  // that is not in the registry (never added, or removed since) falls through to the 404 below.
  const routers = new Map<string, { upstream: object; router: Router }>();
  app.use((req, res, next) => {
    const name = /^(?:\/\.well-known\/oauth-protected-resource)?\/([a-z0-9-]+)\/mcp$/.exec(req.path)?.[1];
    const upstream = name && registry.get(name);
    if (!name || !upstream) { if (name) routers.delete(name); return next(); }
    let hit = routers.get(name);
    if (!hit || hit.upstream !== upstream) {
      hit = { upstream, router: upstreamRouter({ name, upstream, resource: provider.resourceUrl(name), metadataUrl: `${cfg.publicUrl}/.well-known/oauth-protected-resource/${name}/mcp`, publicAuthServer: cfg.publicUrl, verifier: provider, getCredentials: (id) => provider.credentialsFor(id), audit, fetchImpl: opts.fetchImpl }) };
      routers.set(name, hit);
    }
    hit.router(req, res, next);
  });
  app.use((_req, res) => { res.status(404).json({ error: "not_found" }); });
  const sweeper = setInterval(() => store.sweep(), 60_000); sweeper.unref();
  if (opts.watch) registry.start();
  return { app, store, provider, audit, registry };
}
