#!/usr/bin/env node
// mcpctl: manage the gateway's upstreams from a shell on the gateway host. Local only: it serves nothing.
// Each subcommand is a module in ./mcpctl/commands/ exporting `usage` and `run`; adding a file adds a command.
import { readdirSync } from "node:fs";
import { clean, CliError, createContext, type Command } from "./mcpctl/lib.js";

const dir = new URL("./mcpctl/commands/", import.meta.url);
const names = readdirSync(dir).filter((f) => f.endsWith(".js")).map((f) => f.slice(0, -3)).sort();
const load = (n: string) => import(new URL(`${n}.js`, dir).href) as Promise<Command>;

const [cmd, ...argv] = process.argv.slice(2);
if (!cmd || !names.includes(cmd)) {
  const help = cmd === "help" || cmd === "--help" || cmd === "-h";
  const lines = [cmd && !help ? `mcpctl: unknown command '${clean(cmd)}'` : "", "usage:", ...(await Promise.all(names.map(load))).map((c) => `  ${c.usage}`),
    "", "Config: $GATEWAY_CONFIG, default ~/.config/mcp-gateway/config.json"].filter((l, i) => i > 0 || l);
  (help ? console.log : console.error)(lines.join("\n"));
  process.exit(help ? 0 : 2);
}
try {
  await (await load(cmd)).run(argv, createContext());
} catch (e) {
  const usage = e instanceof CliError ? false : (e as NodeJS.ErrnoException).code?.startsWith("ERR_PARSE_ARGS");
  console.error(`mcpctl ${cmd}: ${clean((e as Error).message, 600)}`);
  process.exit(usage ? 2 : 1);
}
