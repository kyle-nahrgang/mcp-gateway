import { readdirSync, readFileSync, statSync, watch, type FSWatcher } from "node:fs";
import { join } from "node:path";
import { parseManifest, type UpstreamConfig } from "./config.js";

export interface ReloadResult { added: string[]; changed: string[]; removed: string[]; errors: string[] }
export interface RegistryOptions {
  /** Directory of `<name>.json` manifests. Without it only the inline upstreams exist. */
  dir?: string;
  log?: (msg: string) => void;
  /** Called after the live set changed, with the names that are gone (their tokens must stop working). */
  onRemoved?: (names: string[]) => void;
  /** Called after any change, with the names added, changed or removed (for the audit log: names only). */
  onChange?: (r: ReloadResult) => void;
  pollMs?: number;
}

const MAX_MANIFEST_BYTES = 256 * 1024;

interface Loaded { name: string; upstream: UpstreamConfig; sig: string }

/**
 * The live set of upstreams: the `upstreams` block of config.json plus one manifest per file in a directory.
 * A manifest with the same name as an inline entry wins. A manifest that fails validation is logged and
 * ignored: the last good version of that file stays in force, and a file that was never good adds nothing.
 * Entries that did not change keep the same object, so the gateway can tell what to rebuild.
 */
export class Registry {
  private current = new Map<string, UpstreamConfig>();
  private files = new Map<string, Loaded>();
  private badSig = new Map<string, string>();
  private watcher?: FSWatcher;
  private timer?: NodeJS.Timeout;
  private debounce?: NodeJS.Timeout;

  constructor(private inline: Record<string, UpstreamConfig>, private opts: RegistryOptions = {}) {
    this.rebuild(false);
    this.reload(false);
  }

  private log(m: string) { (this.opts.log ?? ((x) => console.log(x)))(`upstreams: ${m}`); }
  get(name: string): UpstreamConfig | undefined { return this.current.get(name); }
  names(): string[] { return [...this.current.keys()]; }
  entries(): [string, UpstreamConfig][] { return [...this.current.entries()]; }

  /** Re-read the manifest directory now. Safe to call at any time; never throws. */
  reload(notify = true): ReloadResult {
    const errors: string[] = [];
    const dir = this.opts.dir;
    if (dir) {
      let names: string[] | undefined;
      try { names = readdirSync(dir).filter((f) => f.endsWith(".json") && !f.startsWith(".")).sort(); }
      catch (e) {
        if ((e as NodeJS.ErrnoException).code === "ENOENT") names = [];
        else { const m = `cannot read ${dir}: ${(e as Error).message}; keeping the current set`; if (this.badSig.get("") !== m) this.log(m); this.badSig.set("", m); errors.push(m); }
      }
      if (names) {
        this.badSig.delete("");
        const seen = new Set(names);
        for (const f of [...this.files.keys()]) if (!seen.has(f)) this.files.delete(f);
        for (const f of [...this.badSig.keys()]) if (f && !seen.has(f)) this.badSig.delete(f);
        for (const f of names) {
          try {
            const st = statSync(join(dir, f));
            if (!st.isFile()) continue;
            const sig = `${st.ino}:${st.mtimeMs}:${st.size}`;
            if (this.files.get(f)?.sig === sig || this.badSig.get(f) === sig) continue;
            try {
              if (st.size > MAX_MANIFEST_BYTES) throw new Error(`${f}: larger than ${MAX_MANIFEST_BYTES} bytes`);
              const { name, upstream } = parseManifest(f, readFileSync(join(dir, f), "utf8"));
              this.files.set(f, { name, upstream, sig }); this.badSig.delete(f);
            } catch (e) {
              const m = (e as Error).message;
              this.badSig.set(f, sig); errors.push(m);
              this.log(`rejected ${m}${this.files.has(f) ? " (keeping the previous version)" : ""}`);
            }
          } catch { /* vanished between listing and reading: the next pass sees it gone */ }
        }
      }
    }
    return { ...this.rebuild(notify), errors };
  }

  private rebuild(notify: boolean): ReloadResult {
    const next = new Map<string, UpstreamConfig>(Object.entries(this.inline));
    for (const { name, upstream } of this.files.values()) {
      if (this.inline[name]) this.log(`manifest '${name}' overrides the config.json entry of the same name`);
      next.set(name, upstream);
    }
    const added: string[] = [], changed: string[] = [], removed: string[] = [];
    for (const [n, u] of next) {
      const old = this.current.get(n);
      if (!old) added.push(n);
      else if (JSON.stringify(old) !== JSON.stringify(u)) changed.push(n);
      else next.set(n, old); // unchanged: keep the same object
    }
    for (const n of this.current.keys()) if (!next.has(n)) removed.push(n);
    this.current = next;
    const r = { added, changed, removed, errors: [] };
    if (notify && (added.length || changed.length || removed.length)) {
      this.log(`reloaded: +[${added}] ~[${changed}] -[${removed}]`);
      if (removed.length) this.opts.onRemoved?.(removed);
      this.opts.onChange?.(r);
    }
    return r;
  }

  /** Watch the directory (and poll as a fallback, since file watching is not reliable everywhere). */
  start() {
    const dir = this.opts.dir;
    if (!dir || this.timer) return;
    const attach = () => {
      if (this.watcher) return;
      try {
        this.watcher = watch(dir, () => { clearTimeout(this.debounce); this.debounce = setTimeout(() => this.reload(), 150); this.debounce.unref(); });
        this.watcher.on("error", () => { this.watcher?.close(); this.watcher = undefined; });
      } catch { /* directory missing: the poll attaches later */ }
    };
    attach();
    this.timer = setInterval(() => { attach(); this.reload(); }, this.opts.pollMs ?? 2000);
    this.timer.unref();
  }

  stop() { clearInterval(this.timer); clearTimeout(this.debounce); this.watcher?.close(); this.timer = this.watcher = undefined; }
}
