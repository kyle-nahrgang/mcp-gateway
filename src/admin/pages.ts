// Server-rendered pages; everything dynamic goes through esc(). The one script is fixed text, allowed by its hash.
import { createHash } from "node:crypto";

export const esc = (v: unknown): string => String(v ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

// A button that was pressed says so (installs take minutes), and the connector URL copies with one press.
const SCRIPT = `addEventListener("submit",e=>{const b=e.submitter;if(b)setTimeout(()=>{b.disabled=true;b.textContent="Working…"})});
addEventListener("click",e=>{const b=e.target.closest("[data-copy]");if(b)navigator.clipboard.writeText(b.dataset.copy).then(()=>b.textContent="Copied")})`;
export const SCRIPT_HASH = `'sha256-${createHash("sha256").update(SCRIPT).digest("base64")}'`;

const CSS = `
:root{color-scheme:light dark;--bg:#f5f5f4;--card:#fff;--text:#1c1917;--dim:#78716c;--line:#e7e5e4;--accent:#2563eb;--good:#15803d;--bad:#b91c1c;--warn:#b45309}
@media(prefers-color-scheme:dark){:root{--bg:#161514;--card:#211f1e;--text:#f0eeec;--dim:#a8a29e;--line:#37332f;--accent:#60a5fa;--good:#4ade80;--bad:#f87171;--warn:#fbbf24}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--text);font:15px/1.5 system-ui,sans-serif}
main{max-width:40rem;margin:0 auto;padding:1rem 1rem 4rem}
a{color:var(--accent);text-decoration:none}
header{display:flex;align-items:center;gap:.75rem;margin:.5rem 0 1rem}header h1{font-size:1.35rem;margin:0;flex:1}
.back{display:inline-block;color:var(--dim)}
.card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:1rem;margin:0 0 .75rem}
a.card{display:block;color:inherit}a.card:hover{border-color:var(--accent)}
.card h2{font-size:.95rem;margin:0 0 .6rem}
.line{display:flex;align-items:center;gap:.6rem;flex-wrap:wrap}.grow{flex:1;min-width:0}
.dim{color:var(--dim);font-size:.85rem}.break{overflow-wrap:anywhere}
.pill{font-size:.75rem;font-weight:600;border:1px solid currentColor;border-radius:99px;padding:.05rem .55rem}
.good{color:var(--good)}.bad{color:var(--bad)}.warn{color:var(--warn)}
input[type=text],input[type=password]{font:inherit;width:100%;padding:.5rem .65rem;border:1px solid var(--line);border-radius:8px;background:var(--bg);color:inherit}
button,.button{font:inherit;font-weight:500;padding:.45rem .9rem;border:1px solid var(--line);border-radius:8px;background:var(--card);color:inherit;cursor:pointer}
button.primary,.button.primary{background:var(--accent);border-color:var(--accent);color:var(--card)}
button.danger{color:var(--bad);border-color:var(--bad)}button:disabled{opacity:.6;cursor:wait}
.field{margin:0 0 .85rem}.field>label{display:flex;gap:.5rem;align-items:center;margin-bottom:.25rem;font-weight:500}
.check{display:flex;gap:.6rem;align-items:flex-start;cursor:pointer}.check input{width:1.1rem;height:1.1rem;margin:.2rem 0 0;accent-color:var(--accent);flex:none}
.tool{padding:.6rem 0;border-top:1px solid var(--line)}
details{margin:.6rem 0 0}summary{cursor:pointer;color:var(--dim);font-size:.9rem}details>div{padding-top:.7rem}
pre{white-space:pre-wrap;overflow-wrap:anywhere;font-size:.8rem;margin:.6rem 0 0;color:var(--dim)}
.flash{border-left:4px solid var(--good)}.flash.failed{border-left-color:var(--bad)}
.actions{display:flex;gap:.5rem;flex-wrap:wrap}.actions form{margin:0}
`;

export interface Flash { ok: boolean; message: string; output: string }

const banner = (f: Flash | undefined) => f
  ? `<div class="card flash${f.ok ? "" : " failed"}" role="status"><b>${esc(f.message)}</b>${f.output ? `<details${f.ok ? "" : " open"}><summary>Details</summary><pre>${esc(f.output)}</pre></details>` : ""}</div>`
  : "";

export const page = (title: string, body: string, o: { flash?: Flash; home?: boolean; aside?: string } = {}): string =>
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title><style>${CSS}</style></head><body><main>${o.home ? "" : `<a class="back" href="/">&larr; All MCPs</a>`}<header><h1>${esc(title)}</h1>${o.aside ?? ""}</header>${banner(o.flash)}${body}</main><script>${SCRIPT}</script></body></html>`;

export const form = (action: string, csrf: string, inner: string): string =>
  `<form method="post" action="${esc(action)}" autocomplete="off"><input type="hidden" name="csrf" value="${esc(csrf)}">${inner}</form>`;

const STATES: Record<string, [string, string]> = { active: ["Running", "good"], activating: ["Starting", "warn"], inactive: ["Stopped", "bad"], failed: ["Failed", "bad"], invalid: ["Broken", "bad"] };
const pill = (state: string) => {
  const [label, colour] = STATES[state] ?? [state, "dim"];
  return `<span class="pill ${colour}">${esc(label)}</span>`;
};

export interface Row { name: string; state: string; version: string; tools: string; source: string }

export const listPage = (rows: Row[], flash?: Flash): string => page("MCPs", rows.length
  ? rows.map((r) => `<a class="card" href="/mcp/${esc(r.name)}"><div class="line"><b class="grow">${esc(r.name)}</b>${pill(r.state)}</div><div class="dim">${[r.tools && `${r.tools} tools shown`, r.version && `version ${r.version}`].filter(Boolean).map(esc).join(" &middot; ")}</div>${r.state === "invalid" ? `<div class="dim break">${esc(r.source)}</div>` : ""}</a>`).join("")
  : `<div class="card">No MCPs yet.</div>`, { home: true, flash, aside: `<a class="button primary" href="/add">Add MCP</a>` });

export interface Detail {
  name: string;
  connector: string;
  managed: boolean;
  why?: string;
  state?: string;
  version?: string;
  source?: string;
  envFile?: string;
  keys: { name: string; set: boolean }[];
  tools?: { name: string; hash: string; shown: boolean; hints: string; description: string; changed: boolean }[];
  toolsError?: string;
}

// Paths the install needs, as opposed to the logins and tokens a person comes here to enter.
const INTERNAL = /_(DIR|FILE|PATH)$/;

const keyField = (k: Detail["keys"][number]) => `<div class="field"><label><code class="grow break">${esc(k.name)}</code>${k.set ? "" : `<span class="pill warn">Missing</span>`}</label><input type="password" name="value:${esc(k.name)}" autocomplete="new-password" aria-label="${esc(k.name)}" placeholder="${k.set ? "Saved. Type to replace" : "Enter value"}"></div>`;

function keysCard(d: Detail, csrf: string): string {
  const main = d.keys.filter((k) => !INTERNAL.test(k.name));
  const internal = d.keys.filter((k) => INTERNAL.test(k.name));
  const fresh = [0, 1, 2].map((i) => `<div class="field line"><input class="grow" type="text" name="newkey${i}" placeholder="NAME" aria-label="New key name"><input class="grow" type="password" name="newvalue${i}" autocomplete="new-password" placeholder="Value" aria-label="New key value"></div>`).join("");
  const drop = d.keys.map((k) => `<label class="check"><input type="checkbox" name="remove:${esc(k.name)}"><code>${esc(k.name)}</code></label>`).join("");
  return `<section class="card"><h2>Keys</h2>${form(`/mcp/${d.name}/keys`, csrf, `
${main.map(keyField).join("") || `<p class="dim">No keys yet.</p>`}
<button class="primary">Save and restart</button>
<details><summary>Add a key</summary><div>${fresh}</div></details>
${d.keys.length ? `<details><summary>Remove keys</summary><div>${drop}</div></details>` : ""}
${internal.length ? `<details><summary>Internal settings (${internal.length})</summary><div>${internal.map(keyField).join("")}</div></details>` : ""}
`)}<p class="dim break">Saved values are never shown. File: ${esc(d.envFile)}</p></section>`;
}

const sentence = (text: string) => /^(.{0,140}?[.!?])(\s|$)/.exec(text)?.[1] ?? (text.length > 140 ? `${text.slice(0, 140)}…` : text);

function toolsCard(d: Detail, csrf: string): string {
  if (d.toolsError) return `<section class="card"><h2>Tools</h2><p class="warn">${esc(d.toolsError)}</p></section>`;
  const tools = d.tools ?? [];
  const list = tools.map((t) => `<label class="check tool"><input type="checkbox" name="tool" value="${esc(t.hash)} ${esc(t.name)}"${t.shown ? " checked" : ""}${d.managed ? "" : " disabled"}><span class="grow break"><b>${esc(t.name)}</b>${t.changed ? ` <span class="pill warn">Changed since you allowed it</span>` : ""}${t.hints ? ` <span class="dim">${esc(t.hints.replace(/[[\]]/g, ""))}</span>` : ""}<br><span class="dim">${esc(sentence(t.description))}</span></span></label>`).join("");
  const inner = `<p class="dim">Checked tools are available in claude.ai.</p>${list}${d.managed ? `<p><button class="primary">Save tools</button></p>` : ""}`;
  return `<section class="card"><h2>Tools (${tools.filter((t) => t.shown).length} of ${tools.length})</h2>${d.managed ? form(`/mcp/${d.name}/tools`, csrf, inner) : inner}</section>`;
}

export function detailPage(d: Detail, csrf: string, flash?: Flash): string {
  const button = (verb: string, label: string) => form(`/mcp/${d.name}/${verb}`, csrf, `<button>${label}</button>`);
  const head = `<section class="card">
<div class="line"><span class="grow dim break">${esc(d.connector)}</span><button type="button" data-copy="${esc(d.connector)}">Copy URL</button></div>
${d.managed ? `<p class="dim break">Version ${esc(d.version)} &middot; ${esc(d.source)}</p>` : `<p class="warn">Not managed here (${esc(d.why)}). You can look, not change.</p>`}
<div class="actions">${button("doctor", "Check")}${d.managed ? button("restart", "Restart") + button("update", "Update") + button("rollback", "Roll back") : ""}</div></section>`;
  const danger = d.managed ? `<details class="card"><summary>Remove this MCP</summary><div>${form(`/mcp/${d.name}/remove`, csrf, `<div class="field"><label>Type ${esc(d.name)} to confirm</label><input type="text" name="confirm"></div><label class="check"><input type="checkbox" name="deleteEnv">Also delete its keys</label><p><button class="danger">Remove</button></p>`)}</div></details>` : "";
  // A server that cannot start needs its keys first; otherwise the tools are what people come to change.
  return page(d.name, head + (d.managed ? keysCard(d, csrf) : "") + toolsCard(d, csrf) + danger, { flash, aside: d.state ? pill(d.state) : "" });
}

const field = (name: string, label: string, placeholder: string, extra = "") => `<div class="field"><label for="${name}">${label}</label><input type="text" id="${name}" name="${name}" placeholder="${placeholder}" ${extra}></div>`;

export const addPage = (csrf: string, flash?: Flash): string => page("Add MCP", `<section class="card">${form("/add", csrf, `
${field("name", "Name", "books", `required pattern="[a-z0-9][a-z0-9-]{0,30}" autocapitalize="none"`)}
${field("source", "Git URL or npm package", "https://github.com/owner/repo", `required autocapitalize="none"`)}
${field("run", "Start command", "node src/server.js", `required autocapitalize="none"`)}
${field("keys", "Key names it needs (optional)", "API_TOKEN OTHER_KEY", `autocapitalize="characters"`)}
<details><summary>More options</summary><div>
${field("ref", "Branch, tag or commit", "default branch")}
${field("install", "Build command", "npm install")}
<label class="check"><input type="checkbox" name="http">It serves HTTP itself (leave off for a normal stdio server)</label>
</div></details>
<p class="warn">This code runs on your server as you, with no sandbox. It can read your files and keys.</p>
<label class="check"><input type="checkbox" name="trust" required>I trust this code</label>
<p><button class="primary">Install</button> <span class="dim">Can take a few minutes. Tools start hidden.</span></p>
`)}</section>`, { flash });
