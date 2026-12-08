// Editing an upstream's KEY=value file without ever handing a value back to the page.
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { CliError } from "../mcpctl/errors.js";

const KEY = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const LINE = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/;

/** The names in the file and whether each has a value. Values stay here. */
export function envKeys(path: string): { name: string; set: boolean }[] {
  if (!existsSync(path)) return [];
  const found = new Map<string, boolean>();
  for (const line of readFileSync(path, "utf8").split(/\r?\n/)) {
    const m = line.trimStart().startsWith("#") ? null : LINE.exec(line);
    if (m) found.set(m[1], !["", "''", '""'].includes(m[2].trim()));
  }
  return [...found].map(([name, set]) => ({ name, set }));
}

/** Quote so that systemd's EnvironmentFile and the runner's own parser read back exactly `value`. */
function quoted(name: string, value: string): string {
  if (/[\p{Cc}\p{Zl}\p{Zp}]/u.test(value)) throw new CliError(`the value of ${name} must be one line`);
  if (!value.includes("'")) return `'${value}'`;
  if (!/["\\$`]/.test(value)) return `"${value}"`;
  throw new CliError(`the value of ${name} mixes ' with one of " \\ $ \`, which cannot be stored safely`);
}

/** Set and remove keys, keeping every other line. The file ends up mode 600. */
export function editEnv(path: string, set: Map<string, string>, remove: Set<string>): void {
  for (const name of set.keys()) if (!KEY.test(name)) throw new CliError(`'${name}' is not a variable name`);
  const target = existsSync(path) ? realpathSync(path) : path; // a symlinked file stays a symlink
  const lines = existsSync(target) ? readFileSync(target, "utf8").split(/\r?\n/) : [];
  while (lines.at(-1) === "") lines.pop();
  const left = new Map([...set].map(([name, value]) => [name, `${name}=${quoted(name, value)}`]));
  const out: string[] = [];
  for (const line of lines) {
    const name = line.trimStart().startsWith("#") ? undefined : LINE.exec(line)?.[1];
    if (name && (remove.has(name) || set.has(name))) {
      const next = left.get(name);
      if (next) out.push(next);
      left.delete(name);
    } else out.push(line);
  }
  out.push(...left.values());
  mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
  const tmp = `${target}.${process.pid}.tmp`;
  writeFileSync(tmp, `${out.join("\n")}\n`, { mode: 0o600 });
  renameSync(tmp, target);
}
