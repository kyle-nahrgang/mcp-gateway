// A pretend gateway host for the update and doctor tests: temporary directories, and fakes for systemctl, npm
// and tailscale. The fake systemctl runs the generated ExecStart line. git and node are real.
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createContext, type Command } from "../src/mcpctl/lib.js";
import { realExec, type Exec } from "../src/mcpctl/system.js";

export const PUBLIC = "http://127.0.0.1:1";
const PROC_HEADER = "  sl  local_address rem_address   st\n";

// A server binds its port well after it is chosen, so ports come from below the ephemeral range (where listen(0)
// and outgoing connections cannot take them meanwhile), in a block per test process.
let nextPort = 27_000 + (process.pid % 250) * 20;
const isFree = (port: number) => new Promise<boolean>((ok) => {
  const s = createServer();
  s.once("error", () => ok(false));
  s.listen(port, "127.0.0.1", () => s.close(() => ok(true)));
});
export const freePort = async (): Promise<number> => {
  for (;;) { const port = nextPort++; if (await isFree(port)) return port; }
};

const words = (line: string) => [...line.matchAll(/"((?:\\.|[^"\\])*)"|(\S+)/g)].map((m) => (m[1] !== undefined ? m[1].replace(/\\(.)/g, "$1") : m[2]).replaceAll("$$", () => "$").replaceAll("%%", "%"));

/** An HTTP MCP server whose tools and health come from spec.json next to it. */
export const SERVER = `import http from "node:http";
import { readFileSync } from "node:fs";
const spec = JSON.parse(readFileSync(new URL("./spec.json", import.meta.url), "utf8"));
if (spec.broken) process.exit(1);
http.createServer((req, res) => {
  if (req.method !== "POST") return void res.writeHead(405).end();
  let b = ""; req.on("data", (c) => (b += c)); req.on("end", () => {
    const m = JSON.parse(b);
    if (m.id === undefined) return void res.writeHead(202).end();
    if (spec.error) return void res.writeHead(500).end("LEAKED-REPLY-BODY");
    const result = m.method === "initialize" ? { protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "f", version: "1" } }
      : { tools: spec.tools.map((name) => ({ name, inputSchema: { type: "object" } })) };
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: m.id, result }));
  });
}).listen(Number(process.env.PORT), process.env.HOST);
`;

export function makeRepo(dir: string) {
  mkdirSync(dir, { recursive: true });
  const git = (...args: string[]) => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.test", "-c", "protocol.file.allow=always", ...args], { stdio: "pipe" }).toString().trim();
  git("init", "-q", "-b", "main");
  const commit = (message: string, files: Record<string, string> = {}) => {
    for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
    git("add", "-A");
    git("commit", "-qm", message, "--allow-empty");
    return git("rev-parse", "HEAD");
  };
  return { dir, git, commit };
}

export function makeHost(prefix: string) {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const calls: string[][] = [];
  const running = new Map<string, ChildProcess>();
  const flags = {
    loose: (_dir: string): boolean => false,
    funnel: "{}",
    units: new Map<string, string>(),
    pids: new Map<string, number>(),
    npm: { latest: "1.0.0", broken: [] as string[] },
  };
  mkdirSync(join(root, "proc"));
  mkdirSync(join(root, "upstreams.d"));
  const proc = (text = "") => writeFileSync(join(root, "proc", "tcp"), PROC_HEADER + text);
  proc();
  const env: NodeJS.ProcessEnv = {
    GATEWAY_CONFIG: join(root, "config.json"), HOME: join(root, "home"), PATH: process.env.PATH,
    MCPCTL_APPS_DIR: join(root, "apps"), MCPCTL_UNIT_DIR: join(root, "units"), MCPCTL_ENV_DIR: join(root, "envs"),
    MCPCTL_PROC_NET: join(root, "proc"), MCPCTL_PROC_DIR: join(root, "proc"), MCPCTL_START_TIMEOUT_MS: "40000",
  };

  async function stop(unit: string) {
    const child = running.get(unit);
    running.delete(unit);
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    const gone = new Promise((r) => child.once("exit", r));
    child.kill("SIGKILL");
    await gone;
  }

  async function systemctl([, verb, ...rest]: string[]) {
    const unit = rest.at(-1)!;
    const ok = { code: 0, stdout: "", stderr: "" };
    if (verb === "is-active") {
      const c = running.get(unit);
      const state = flags.units.get(unit) ?? (!c ? "inactive" : c.exitCode === null && c.signalCode === null ? "active" : "failed");
      return { ...ok, code: state === "active" ? 0 : 3, stdout: `${state}\n` };
    }
    if (verb === "show") return { ...ok, stdout: `${flags.pids.get(unit) ?? 0}\n` };
    if (verb === "disable" || verb === "stop") await stop(unit);
    if (verb === "restart") {
      await stop(unit);
      proc();
      const lines = readFileSync(join(root, "units", unit), "utf8").split("\n");
      const get = (k: string) => lines.find((l) => l.startsWith(`${k}=`))?.slice(k.length + 1);
      const [cmd, ...argv] = words(get("ExecStart")!);
      const extra = Object.fromEntries(words(get("Environment") ?? "").map((p) => p.split("=")));
      running.set(unit, spawn(cmd, argv, { cwd: get("WorkingDirectory"), env: { PATH: process.env.PATH, ...extra }, stdio: "ignore" }));
      if (flags.loose(get("WorkingDirectory")!)) proc(`   0: 00000000:${Number(extra.PORT).toString(16).toUpperCase().padStart(4, "0")} 00000000:0000 0A\n`);
    }
    return ok;
  }

  function npm(args: string[]) {
    const ok = { code: 0, stdout: "", stderr: "" };
    if (args[0] === "view") return { ...ok, stdout: JSON.stringify(flags.npm.latest) };
    if (!args.includes("--prefix")) return ok; // npm ci or install inside a clone
    const dir = args[args.indexOf("--prefix") + 1];
    const version = args.at(-1)!.split("@")[1] ?? flags.npm.latest;
    const pkg = join(dir, "node_modules", "fake-pkg"), bin = join(dir, "node_modules", ".bin");
    mkdirSync(pkg, { recursive: true });
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(pkg, "package.json"), JSON.stringify({ version }));
    writeFileSync(join(pkg, "server.mjs"), SERVER);
    writeFileSync(join(pkg, "spec.json"), JSON.stringify({ tools: ["ping"], broken: flags.npm.broken.includes(version) }));
    rmSync(join(bin, "fake-http"), { force: true });
    writeFileSync(join(bin, "fake-http"), `#!/usr/bin/env node\nimport(${JSON.stringify(`file://${join(pkg, "server.mjs")}`)});\n`);
    chmodSync(join(bin, "fake-http"), 0o755);
    return ok;
  }

  const exec: Exec = async (cmd, args, opts) => {
    calls.push([cmd, ...args]);
    if (cmd === "systemctl") return systemctl(args);
    if (cmd === "npm") return npm(args);
    if (cmd === "tailscale") return { code: 0, stdout: flags.funnel, stderr: "" };
    if (cmd === "git" || cmd === "node") return realExec(cmd, args, { ...opts, capture: true });
    throw new Error(`the test does not allow running ${cmd}`);
  };

  let output: string[] = [];
  const mcpctl = async (command: { run: Command["run"] }, args: string[]) => {
    output = [];
    await command.run(args, createContext(env, (l) => output.push(l), exec));
    return output.join("\n");
  };
  const writeConfig = (over: object = {}) => writeFileSync(env.GATEWAY_CONFIG!, JSON.stringify({
    publicUrl: PUBLIC, dataDir: join(root, "data"), google: { clientId: "gid", clientSecret: "GOOGLE-SECRET-VALUE" }, allowedEmails: ["a@example.test"], ...over,
  }));

  return {
    root, env, calls, running, flags, mcpctl, writeConfig, exec,
    out: () => output.join("\n"),
    manifest: (name: string) => JSON.parse(readFileSync(join(root, "upstreams.d", `${name}.json`), "utf8")),
    close: async () => { for (const unit of [...running.keys()]) await stop(unit); rmSync(root, { recursive: true, force: true }); },
    stop,
    restart: (name: string) => systemctl(["--user", "restart", `mcp-up-${name}.service`]),
  };
}
