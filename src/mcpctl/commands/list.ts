import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { parseManifest, toolAllowed, upstreamToolAllowed, type UpstreamConfig } from "../../config.js";
import { clean, type Context } from "../lib.js";
import { parseSource, unitName } from "../service.js";
import { settings } from "../system.js";

export const usage = "mcpctl list    every upstream: port, unit state, installed version, visible/listed tools, source";

export async function run(argv: string[], ctx: Context): Promise<void> {
  parseArgs({ args: argv, options: {} });
  const cfg = ctx.config();
  const set = settings(ctx.env);
  const dir = cfg.upstreamsDir!;
  const manifests = new Set((existsSync(dir) ? readdirSync(dir) : []).filter((f) => f.endsWith(".json") && !f.startsWith(".")).map((f) => f.slice(0, -5)));
  const names = [...new Set([...manifests, ...Object.keys(cfg.upstreams)])].sort();
  if (!names.length) return ctx.out("No upstreams.");

  const capture = async (cmd: string, args: string[]) => (await ctx.exec(cmd, args, { capture: true }).catch(() => ({ stdout: "" }))).stdout.trim();
  const rows = [["NAME", "PORT", "STATE", "VERSION", "TOOLS", "SOURCE"]];
  const problems: string[] = [];
  for (const name of names) {
    let upstream: UpstreamConfig, raw: Record<string, unknown> = {};
    try {
      if (manifests.has(name)) {
        const text = readFileSync(join(dir, `${name}.json`), "utf8");
        upstream = parseManifest(`${name}.json`, text).upstream;
        raw = JSON.parse(text);
      } else upstream = cfg.upstreams[name];
    } catch (e) {
      // A JSON parse error quotes the file, which may hold header secrets: never echo it.
      problems.push(`${clean(name)}: ${clean((e as Error).message.replace(/not valid JSON.*/s, "not valid JSON"))}`);
      continue;
    }
    const managed = raw.unit === unitName(name);
    const state = managed ? await capture(set.systemctl, ["--user", "is-active", unitName(name)]) : "-";
    let version = "-";
    const source = managed ? parseSource(raw.source) : undefined;
    const app = join(set.appsDir, name);
    if (source?.kind === "git") version = await capture("git", ["-C", app, "rev-parse", "--short", "HEAD"]);
    else if (source?.kind === "npm") {
      try { version = String(JSON.parse(readFileSync(join(app, "node_modules", source.pkg, "package.json"), "utf8")).version); } catch { version = ""; }
    }
    const listed = Object.keys(upstream.snapshot ?? {});
    const tools = upstream.snapshot ? `${listed.filter((t) => upstreamToolAllowed(upstream, t)).length}/${listed.length}`
      : upstream.tools?.allow && !upstream.tools.allow.length ? "0/?" : toolAllowed(upstream.tools, "") ? "all/?" : "?";
    rows.push([name, new URL(upstream.url).port || "-", clean(state || "unknown"), clean(version || "?", 40), tools,
      manifests.has(name) ? clean(raw.source ?? "manifest", 120) : "config.json"]);
  }
  const width = rows[0].map((_, i) => Math.max(...rows.map((r) => r[i].length)));
  for (const r of rows) ctx.out(r.map((c, i) => c.padEnd(width[i])).join("  ").trimEnd());
  for (const p of problems) ctx.out(`INVALID ${p}`);
}
