// What `add`, `list` and `remove` share: names, sources, the generated systemd unit and token cleanup.
// Everything here that ends up in a file or on a command line is checked here.
import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Config } from "../config.js";
import { CliError } from "./errors.js";

const NAME = /^[a-z0-9][a-z0-9-]{0,30}$/; // the gateway's rule, which is also safe as a file and unit name
const TAKEN = new Set(["mcp-gateway", "gateway", "systemd"]); // would share a directory under ~/.config

export function checkName(name: string): string {
  if (!NAME.test(name)) throw new CliError(`'${name}' is not a usable name: lowercase letters, digits and dashes, at most 31`);
  if (TAKEN.has(name)) throw new CliError(`the name '${name}' is reserved`);
  return name;
}

export const unitName = (name: string) => `mcp-up-${name}.service`;

const CONTROL = /[\p{Cc}\p{Zl}\p{Zp}]/u;
export function checkText(value: string, what: string): string {
  if (CONTROL.test(value)) throw new CliError(`${what} must not contain newlines or control characters`);
  return value;
}

/** A path that goes into a unit file, where `*?[` would be expanded and a final backslash joins lines. */
export function checkPath(path: string, what: string): string {
  checkText(path, what);
  if (!isAbsolute(path) || /[*?[]/.test(path) || path.endsWith("\\")) throw new CliError(`${what} '${path}' must be an absolute path without * ? [ or a trailing backslash`);
  return path;
}

/** Split a command into arguments. Quotes group words; nothing is expanded and no shell is ever involved. */
export function splitCommand(text: string, what = "--run"): string[] {
  checkText(text, what);
  const argv: string[] = [];
  let word: string | undefined, quote = "";
  for (const ch of text) {
    if (quote) { if (ch === quote) quote = ""; else word += ch; }
    else if (ch === '"' || ch === "'") { quote = ch; word ??= ""; }
    else if (ch === " ") { if (word !== undefined) argv.push(word); word = undefined; }
    else word = (word ?? "") + ch;
  }
  if (quote) throw new CliError(`${what} has an unclosed quote`);
  if (word !== undefined) argv.push(word);
  if (!argv[0] || argv[0].startsWith("-") || argv[0].includes("=")) throw new CliError(`${what} must start with a program name`);
  if (argv.includes(";")) throw new CliError(`${what} takes one command, not several`);
  return argv;
}

export type Source = { kind: "git"; url: string; ref?: string } | { kind: "npm"; spec: string; pkg: string };

export function gitSource(url: string, ref?: string): Source {
  checkText(url, "--git");
  const scp = /^[A-Za-z0-9_][A-Za-z0-9._-]*@[A-Za-z0-9][A-Za-z0-9.-]*:[^\s]+$/;
  if (/\s|#|::/.test(url) || !(/^(https|ssh|file):\/\//.test(url) || scp.test(url) || url.startsWith("/"))) throw new CliError("--git takes an https, ssh or file URL, user@host:path, or an absolute path");
  if (/^(https|ssh):/.test(url)) {
    let u: URL;
    try { u = new URL(url); } catch { throw new CliError("--git is not a valid URL"); }
    if (u.password || (u.protocol === "https:" && u.username)) throw new CliError("--git must not carry a password or token: it would be stored in the manifest. Use ssh or a git credential helper");
  }
  if (ref !== undefined && !/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(ref)) throw new CliError("--ref must be a branch, tag or commit");
  return { kind: "git", url, ref };
}

export function npmSource(spec: string): Source {
  const m = /^((?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*)(?:@[\^~]?[A-Za-z0-9][A-Za-z0-9._+-]*)?$/.exec(spec);
  if (!m) throw new CliError("--npm takes a package name from the registry, optionally @version or @tag");
  return { kind: "npm", spec, pkg: m[1] };
}

export const formatSource = (s: Source): string => (s.kind === "npm" ? `npm:${s.spec}` : `git:${s.url}${s.ref ? `#${s.ref}` : ""}`);

export function parseSource(text: unknown): Source | undefined {
  if (typeof text !== "string") return undefined;
  if (text.startsWith("npm:")) return npmSource(text.slice(4));
  if (!text.startsWith("git:")) return undefined;
  const [url, ref] = text.slice(4).split("#");
  return gitSource(url, ref);
}

export const RUNNER_CLI = fileURLToPath(new URL("../runner-cli.js", import.meta.url));

export interface Service {
  name: string;
  dir: string;
  port: number;
  /** The MCP command. With `http` it serves HTTP itself; otherwise the stdio runner wraps it. */
  argv: string[];
  http: boolean;
  envFile: string;
  /** Registered with the local Claude Code, so `remove` takes it out again. */
  claude: boolean;
}

const specifiers = (s: string) => s.replaceAll("%", () => "%%");
const quote = (s: string) => `"${specifiers(s.replaceAll("\\", () => "\\\\").replaceAll('"', () => '\\"'))}"`;
const execArg = (s: string) => quote(s).replaceAll("$", () => "$$"); // ExecStart also expands variables
const marker = (name: string) => `# mcpctl-managed: ${name}`;

/** A user unit asking for the same hardening as the ones in deploy/ (which some systems skip: see doctor). */
export function renderUnit(s: Service): string {
  checkName(s.name);
  checkPath(s.dir, "the install directory");
  checkPath(s.envFile, "the env file");
  const argv = s.argv.map((a) => checkText(a, "--run").replaceAll("{port}", () => String(s.port)));
  const command = s.http ? argv
    : ["node", checkPath(RUNNER_CLI, "the runner"), "--port", String(s.port), "--env-file", s.envFile, "--cwd", s.dir, "--", ...argv];
  return [
    `# Generated by mcpctl add. Run it again to change this file.`,
    marker(s.name),
    ...(s.claude ? ["# mcpctl-claude: registered"] : []),
    "[Unit]",
    `Description=MCP ${s.name} (loopback only, behind mcp-gateway)`,
    "After=network-online.target",
    "",
    "[Service]",
    `WorkingDirectory=${specifiers(s.dir)}`,
    // The runner binds loopback itself. A server with its own HTTP is told to, and `add` checks that it did.
    ...(s.http ? [`Environment=${quote(`PORT=${s.port}`)} ${quote("HOST=127.0.0.1")}`, `EnvironmentFile=-${specifiers(s.envFile)}`] : []),
    `ExecStart=/usr/bin/env ${command.map(execArg).join(" ")}`,
    "Restart=on-failure",
    "RestartSec=3",
    "NoNewPrivileges=true",
    "PrivateTmp=true",
    "ProtectSystem=strict",
    "ProtectHome=read-only",
    "",
    "[Install]",
    "WantedBy=default.target",
    "",
  ].join("\n");
}

export function readUnit(file: string, name: string): { managed: boolean; claude: boolean } | undefined {
  if (!existsSync(file)) return undefined;
  const lines = readFileSync(file, "utf8").split("\n");
  return { managed: lines.includes(marker(name)), claude: lines.includes("# mcpctl-claude: registered") };
}

/**
 * Drop every sign-in and stored credential for an upstream name. The running gateway does this itself when a
 * manifest disappears; doing it here too covers a gateway that is stopped, or a remove and re-add it never saw.
 */
export async function revokeTokens(cfg: Config, name: string): Promise<void> {
  if (!isAbsolute(cfg.dataDir) || !existsSync(join(cfg.dataDir, "gateway.db"))) return;
  const { Store } = await import("../store.js");
  const store = new Store(cfg.dataDir);
  try {
    store.db.exec("PRAGMA busy_timeout=5000");
    store.revokeResource(`${cfg.publicUrl}/${name}/mcp`);
  } finally { store.db.close(); }
}
