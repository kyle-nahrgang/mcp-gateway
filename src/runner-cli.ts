import { startRunner } from "./runner.js";

// node dist/src/runner-cli.js --port 8101 [--env-file PATH] [--cwd DIR] [--idle-minutes 30] [--max-sessions 8] -- command [args...]
const argv = process.argv.slice(2);
const dd = argv.indexOf("--");
const flags = dd < 0 ? argv : argv.slice(0, dd);
const cmd = dd < 0 ? [] : argv.slice(dd + 1);
const get = (n: string) => { const i = flags.indexOf(`--${n}`); return i >= 0 ? flags[i + 1] : undefined; };
const port = Number(get("port"));
if (!cmd.length || !Number.isInteger(port) || port < 0 || port > 65535) {
  console.error("usage: runner-cli --port N [--env-file PATH] [--cwd DIR] [--idle-minutes N] [--max-sessions N] -- command [args...]");
  process.exit(2);
}
const idle = get("idle-minutes"), max = get("max-sessions");
const runner = await startRunner({
  command: cmd[0], args: cmd.slice(1), port, envFile: get("env-file"), cwd: get("cwd"),
  idleMs: idle ? Number(idle) * 60_000 : undefined, maxSessions: max ? Number(max) : undefined,
});
const stop = () => runner.close().finally(() => process.exit(0));
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
