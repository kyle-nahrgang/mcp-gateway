import { existsSync, linkSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import { parseManifest, upstreamToolAllowed, type UpstreamConfig } from "../../config.js";
import { listUpstreamTools } from "../discover.js";
import { clean, CliError, updateManifest, type Context, type Manifest } from "../lib.js";
import { formatDiff, refreshTools } from "../refresh.js";
import { checkName, checkPath, checkText, formatSource, gitSource, npmSource, parseSource, readUnit, renderUnit, revokeTokens, splitCommand, unitName, type Service, type Source } from "../service.js";
import { allocatePort, isLoopbackAddress, listeners, settings } from "../system.js";

export const usage = 'mcpctl add <name> (--git <url> [--ref R] | --npm <pkg[@version]>) --run "<cmd>" [--http [--path /mcp]] [--install "<cmd>"]... [--env-file PATH] [--env-key NAME]... [--title T] [--port N] [--claude] [--dry-run]    install and publish an upstream';

export async function run(argv: string[], ctx: Context): Promise<void> {
  const { values, positionals } = parseArgs({
    args: argv, allowPositionals: true,
    options: {
      git: { type: "string" }, npm: { type: "string" }, ref: { type: "string" }, run: { type: "string" },
      http: { type: "boolean" }, path: { type: "string" }, install: { type: "string", multiple: true },
      "env-file": { type: "string" }, "env-key": { type: "string", multiple: true }, title: { type: "string" },
      port: { type: "string" }, claude: { type: "boolean" }, "dry-run": { type: "boolean" },
    },
  });
  if (positionals.length !== 1) throw new CliError(`usage: ${usage}`);
  const name = checkName(positionals[0]);
  const cfg = ctx.config();
  const set = settings(ctx.env);
  const unit = unitName(name);
  const file = join(cfg.upstreamsDir!, `${name}.json`);
  const unitFile = join(set.unitDir, unit);
  const dir = join(set.appsDir, name);

  // Adding a name that exists updates it, but only what an earlier `add` made.
  let old: Manifest | undefined;
  if (existsSync(file)) {
    const text = readFileSync(file, "utf8");
    try { parseManifest(`${name}.json`, text); }
    // A JSON parse error quotes the file, which may hold header secrets: never echo it.
    catch (e) { throw new CliError((e as Error).message.replace(/not valid JSON.*/s, "not valid JSON")); }
    old = JSON.parse(text) as Manifest;
    if (old.unit !== unit) throw new CliError(`${file} was not created by mcpctl add; it is left alone`);
  } else if (Object.hasOwn(cfg.upstreams, name)) {
    throw new CliError(`'${name}' is defined in config.json; a manifest would replace that live entry. Move it out first`);
  }
  if (readUnit(unitFile, name)?.managed === false) throw new CliError(`${unitFile} was not created by mcpctl add; it is left alone`);
  if (!old && existsSync(dir)) throw new CliError(`${dir} already exists but no upstream uses it; delete it or pick another name`);

  if (values.git !== undefined && values.npm !== undefined) throw new CliError("choose one of --git and --npm");
  const stored = parseSource(old?.source);
  const given = values.git !== undefined ? gitSource(values.git, values.ref ?? (stored?.kind === "git" ? stored.ref : undefined))
    : values.npm !== undefined ? npmSource(values.npm) : undefined;
  if (given && stored && (given.kind === "git" ? stored.kind !== "git" || stored.url !== given.url : stored.kind !== "npm" || stored.pkg !== given.pkg)) {
    throw new CliError(`'${name}' was installed from ${formatSource(stored)}; run mcpctl remove ${name} before installing something else under that name`);
  }
  let source: Source | undefined = given ?? stored;
  if (!source) throw new CliError(`give --git or --npm. usage: ${usage}`);
  if (values.ref !== undefined) {
    if (source.kind !== "git") throw new CliError("--ref goes with --git; for npm use <pkg>@<version>");
    source = gitSource(source.url, values.ref);
  }

  const runText = values.run ?? (old?.run as string | undefined);
  if (!runText) throw new CliError(`give --run: the command that starts the server. It is never taken from the downloaded code`);
  const command = splitCommand(runText);
  const http = values.http ?? old?.http === true;
  if (values.path !== undefined && !http) throw new CliError("--path goes with --http");
  const path = values.path ?? (old ? new URL(String(old.url)).pathname : "/mcp");
  if (!/^\/[A-Za-z0-9._~/-]*$/.test(path)) throw new CliError("--path must be a plain URL path");
  const install = values.install ?? (old?.install as string[] | undefined);
  const steps = (install ?? []).map((s) => splitCommand(s, "--install"));
  const envFile = checkPath(resolve(checkText(values["env-file"] ?? (old?.envFile as string | undefined) ?? join(set.envDir, name, "env"), "--env-file")), "the env file");
  const keys = values["env-key"] ?? [];
  for (const k of keys) if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) throw new CliError(`--env-key '${clean(k)}' is not a variable name (give names only, never values)`);
  const title = checkText(values.title ?? (old?.title as string | undefined) ?? name, "--title");
  checkPath(dir, "the install directory");
  const wanted = values.port === undefined ? undefined : Number(values.port);
  if (old && wanted !== undefined && wanted !== old.port) throw new CliError(`'${name}' already uses port ${old.port}; remove it to change the port`);
  const claudeBefore = readUnit(unitFile, name)?.claude ?? false;

  const urlFor = (port: number) => `http://127.0.0.1:${port}${path}`;
  const fields = (port: number): Manifest => ({
    title, url: urlFor(port), source: formatSource(source), run: runText, port, envFile, unit,
    // Only when used, so a plain stdio manifest stays readable by a gateway that predates these two fields.
    ...(http ? { http: true } : {}), ...(install ? { install } : {}),
  });
  const service = (port: number, cmd: string[], claude: boolean): Service => ({ name, dir, port, argv: cmd, http, envFile, claude });
  const claudeArgs = (port: number) => ["mcp", "add", "-s", "user", "--transport", "http", name, urlFor(port)];
  const connector = `${cfg.publicUrl}/${name}/mcp`;

  if (values["dry-run"]) {
    const port = old ? Number(old.port) : await allocatePort(cfg, ctx.env, wanted);
    const show = (...a: string[]) => ctx.out(`  run: ${a.map((x) => (/^[\w@%+=:,./~^-]+$/.test(x) ? x : JSON.stringify(x))).join(" ")}`);
    ctx.out(`Dry run for '${name}' (${old ? "update" : "new"}): nothing is written or run.`);
    if (source.kind === "git") {
      if (old) show("git", "-C", dir, "fetch", "--tags", "--force", "origin"); else show("git", "clone", "--", source.url, dir);
      if (source.ref) show("git", "-C", dir, "checkout", "--detach", source.ref);
      if (!install) ctx.out(`  run in ${dir}: npm ci or npm install, if the repository has a package.json`);
    } else show(set.npm, "install", "--prefix", dir, "--no-audit", "--no-fund", "--", source.spec);
    for (const s of steps) show(...s);
    ctx.out(`  env file: ${envFile} (${existsSync(envFile) ? "kept as it is" : "created empty, mode 600"})`);
    ctx.out(`  write ${unitFile}:`);
    for (const line of renderUnit(service(port, command, claudeBefore || !!values.claude)).split("\n")) ctx.out(`    ${line}`);
    ctx.out(`  write ${file}:`);
    for (const line of JSON.stringify({ ...(old ?? {}), ...fields(port), tools: old ? old.tools : { allow: [] } }, null, 2).split("\n")) ctx.out(`    ${line}`);
    for (const a of [["daemon-reload"], ["enable", unit], ["restart", unit]]) show(set.systemctl, "--user", ...a);
    if (values.claude && !claudeBefore) show(set.claude, ...claudeArgs(port));
    ctx.out(`  then wait for initialize on ${urlFor(port)}. Connector URL: ${connector}`);
    return;
  }

  const must = async (cmd: string, args: string[], cwd?: string, env?: NodeJS.ProcessEnv) => {
    const r = await ctx.exec(cmd, args, { cwd, env });
    if (r.code !== 0) throw new CliError(`'${[cmd, ...args.slice(0, 3)].join(" ")} ...' failed with exit code ${r.code}`);
  };
  const git = (...args: string[]) => ctx.exec("git", args, { capture: true, env: { ...process.env, ...ctx.env, GIT_TERMINAL_PROMPT: "0", GIT_ALLOW_PROTOCOL: "file:https:ssh" } });
  const gitMust = async (...args: string[]) => {
    const r = await git(...args);
    if (r.code !== 0) throw new CliError(`git ${args.find((a) => !a.startsWith("-") && a !== dir)} failed: ${clean(r.stderr, 400)}`);
    return r.stdout.trim();
  };

  mkdirSync(set.appsDir, { recursive: true });
  let port: number, resolved: string[];
  try {
    if (source.kind === "git") {
      if (!old || !existsSync(dir)) await gitMust("clone", "--quiet", "--", source.url, dir);
      else {
        await gitMust("-C", dir, "fetch", "--quiet", "--tags", "--force", "origin");
        await gitMust("-C", dir, "remote", "set-head", "origin", "--auto");
      }
      if (source.ref || old) {
        const ref = source.ref ?? "HEAD";
        const remote = await git("-C", dir, "rev-parse", "--verify", "--quiet", `origin/${ref}^{commit}`);
        const commit = remote.code === 0 ? remote.stdout.trim() : await gitMust("-C", dir, "rev-parse", "--verify", `${ref}^{commit}`);
        await gitMust("-C", dir, "checkout", "--quiet", "--detach", commit);
      }
      if (!install) {
        const has = (f: string) => existsSync(join(dir, f));
        if (has("package-lock.json") || has("npm-shrinkwrap.json")) await must(set.npm, ["ci", "--no-audit", "--no-fund"], dir);
        else if (has("package.json")) await must(set.npm, ["install", "--no-audit", "--no-fund"], dir);
      }
    } else {
      mkdirSync(dir, { recursive: true });
      await must(set.npm, ["install", "--prefix", dir, "--no-audit", "--no-fund", "--", source.spec], dir);
    }
    for (const [cmd, ...args] of steps) await must(cmd, args, dir);
    // For an npm package, --run may name one of its programs.
    resolved = [...command];
    const bin = join(dir, "node_modules", ".bin", resolved[0]);
    if (source.kind === "npm" && !resolved[0].includes("/") && resolved[0] !== "node" && existsSync(bin)) resolved[0] = bin;

    if (!existsSync(envFile)) {
      mkdirSync(dirname(envFile), { recursive: true, mode: 0o700 });
      writeFileSync(envFile, [`# Environment for the '${name}' MCP, KEY=value per line. Keep this file mode 600.`, ...keys.map((k) => `${k}=`), ""].join("\n"), { flag: "wx", mode: 0o600 });
      ctx.out(`Created ${envFile} (mode 600).${keys.length ? ` Fill in: ${keys.join(", ")}` : " Add any keys the server needs."}`);
    } else {
      if (statSync(envFile).mode & 0o077) ctx.out(`WARNING: ${envFile} is readable by others; chmod 600 it.`);
      const have = new Set(readFileSync(envFile, "utf8").split("\n").map((l) => l.split("=")[0].replace(/^export\s+/, "").trim()));
      const missing = keys.filter((k) => !have.has(k));
      ctx.out(`Kept ${envFile}.${missing.length ? ` It has no line for: ${missing.join(", ")}` : ""}`);
    }

    port = old ? Number(old.port) : await allocatePort(cfg, ctx.env, wanted);
    mkdirSync(set.unitDir, { recursive: true });
    writeFileSync(unitFile, renderUnit(service(port, resolved, claudeBefore)), { mode: 0o644 });
    if (old) {
      updateManifest(file, (m) => { delete m.http; delete m.install; Object.assign(m, fields(port)); });
    } else {
      await revokeTokens(cfg, name); // nothing left over from an earlier upstream of this name
      createManifest(file, { ...fields(port), tools: { allow: [] } });
    }
  } catch (e) {
    if (!old) {
      rmSync(dir, { recursive: true, force: true });
      rmSync(unitFile, { force: true });
    } else ctx.out(`The update of '${name}' stopped part way; its manifest is unchanged. Fix the cause and run add again.`);
    throw e;
  }

  const systemctl = (...args: string[]) => ctx.exec(set.systemctl, ["--user", ...args], { capture: true });
  const mustSystemctl = async (...args: string[]) => {
    const r = await systemctl(...args);
    if (r.code !== 0) throw new CliError(`systemctl --user ${args.join(" ")} failed: ${clean(r.stderr || r.stdout, 400)}`);
  };
  await mustSystemctl("daemon-reload");
  await mustSystemctl("enable", unit);
  await mustSystemctl("restart", unit);

  const upstream: UpstreamConfig = parseManifest(`${name}.json`, readFileSync(file, "utf8")).upstream;
  const deadline = Date.now() + set.startTimeoutMs;
  let answered = false, why = "";
  for (;;) {
    try { await listUpstreamTools(upstream); answered = true; break; } catch (e) { why = (e as Error).message; }
    if (Date.now() >= deadline || (await systemctl("is-active", unit)).stdout.trim() === "failed") break;
    await sleep(300);
  }
  if (listeners(set.procNet, port).some((a) => !isLoopbackAddress(a))) {
    await systemctl("disable", "--now", unit);
    if (!old) {
      rmSync(file, { force: true });
      rmSync(unitFile, { force: true });
      rmSync(dir, { recursive: true, force: true });
      await systemctl("daemon-reload");
    }
    throw new CliError(`the server listened on port ${port} beyond loopback, so it was stopped${old ? "" : " and not added"}. Make it bind 127.0.0.1 (it gets HOST and PORT, and {port} works in --run)`);
  }
  const state = (await systemctl("is-active", unit)).stdout.trim();
  if (!answered || state !== "active") {
    throw new CliError(`installed, but ${unit} ${answered ? `is '${clean(state)}' while something else answers on port ${port}` : `did not answer initialize: ${clean(why, 300)}`}. Check journalctl --user -u ${unit}, fill ${envFile} if it needs keys, then run mcpctl add ${name} again`);
  }

  if (values.claude && !claudeBefore) {
    const r = await ctx.exec(set.claude, claudeArgs(port), { capture: true }).catch((e: Error) => ({ code: 1, stdout: "", stderr: e.message }));
    if (r.code === 0) {
      writeFileSync(unitFile, renderUnit(service(port, resolved, true)), { mode: 0o644 });
      await systemctl("daemon-reload");
      ctx.out(`Registered '${name}' with Claude Code on this host (all its tools: the gateway's policy does not apply locally).`);
    } else ctx.out(`WARNING: could not register with Claude Code: ${clean(r.stderr || r.stdout)}`);
  }

  const report = await refreshTools(ctx, name, { save: true });
  ctx.out("");
  ctx.out(`${old ? "Updated" : "Added"} '${name}': ${unit} is active on 127.0.0.1:${port}.`);
  if (old) for (const line of formatDiff(report)) ctx.out(line);
  const visible = report.tools.filter((t) => upstreamToolAllowed(report.upstream, t.name)).length;
  ctx.out(`${visible} of ${report.tools.length} tool(s) visible through the gateway.${visible ? "" : " All hidden until you allow them:"}`);
  if (!visible) {
    for (const t of report.tools) ctx.out(`  ${clean(t.name, 128)}`);
    ctx.out(`  mcpctl tools ${name}    then    mcpctl allow ${name} <tool>...`);
  }
  ctx.out(`Connector URL for claude.ai: ${connector}`);
  if (!values.claude && !claudeBefore) ctx.out(`For Claude Code on this host (optional): claude ${claudeArgs(port).join(" ")}`);
}

/** Write a new manifest in one step, refusing to replace one that appeared meanwhile. */
function createManifest(file: string, manifest: Manifest): void {
  const text = `${JSON.stringify(manifest, null, 2)}\n`;
  parseManifest(basename(file), text); // never write what the gateway would reject
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = join(dirname(file), `.${process.pid}.new.tmp`); // the gateway ignores dot files
  writeFileSync(tmp, text, { flag: "wx", mode: 0o600 });
  try { linkSync(tmp, file); } finally { rmSync(tmp, { force: true }); }
}
