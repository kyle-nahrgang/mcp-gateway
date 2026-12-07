import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { parseManifest, toolAllowed, upstreamToolAllowed, type UpstreamConfig } from "../../config.js";
import { installedVersion, short, upstreamNames } from "../managed.js";
import { clean, type Context } from "../lib.js";
import { parseSource, unitName } from "../service.js";
import { settings } from "../system.js";

export const usage = "mcpctl list    every upstream: port, unit state, installed version, visible/listed tools, source";

export async function run(argv: string[], ctx: Context): Promise<void> {
  parseArgs({ args: argv, options: {} });
  const cfg = ctx.config();
  const set = settings(ctx.env);
  const dir = cfg.upstreamsDir!;
  const { manifests, names } = upstreamNames(cfg);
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
    const source = managed ? parseSource(raw.source) : undefined;
    const version = source ? await installedVersion(ctx, source, join(set.appsDir, name)).then((v) => short(source, v), () => "?") : "-";
    const listed = Object.keys(upstream.snapshot ?? {});
    const tools = upstream.snapshot ? `${listed.filter((t) => upstreamToolAllowed(upstream, t)).length}/${listed.length}`
      : upstream.tools?.allow && !upstream.tools.allow.length ? "0/?" : toolAllowed(upstream.tools, "") ? "all/?" : "?";
    rows.push([name, new URL(upstream.url).port || "-", clean(state || "unknown"), clean(version, 40), tools,
      manifests.has(name) ? clean(raw.source ?? "manifest", 120) : "config.json"]);
  }
  const width = rows[0].map((_, i) => Math.max(...rows.map((r) => r[i].length)));
  for (const r of rows) ctx.out(r.map((c, i) => c.padEnd(width[i])).join("  ").trimEnd());
  for (const p of problems) ctx.out(`INVALID ${p}`);
}
