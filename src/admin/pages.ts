// Server-rendered pages. No scripts at all; everything dynamic goes through esc().
export const esc = (v: unknown): string => String(v ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

const CSS = `
:root{color-scheme:light dark;--line:#8884}
body{font:16px/1.45 system-ui,sans-serif;max-width:46rem;margin:0 auto;padding:1rem}
h1{font-size:1.4rem}h2{font-size:1.1rem;margin-top:2rem;border-top:1px solid var(--line);padding-top:1rem}
table{border-collapse:collapse;width:100%}td,th{text-align:left;padding:.35rem .6rem .35rem 0;border-bottom:1px solid var(--line);vertical-align:top}
input[type=text],input[type=password],select{font:inherit;width:100%;box-sizing:border-box;padding:.35rem}
button{font:inherit;padding:.35rem .9rem;margin:.2rem .4rem .2rem 0}
label{display:block;margin:.7rem 0}label.row{display:flex;gap:.5rem;align-items:baseline}
pre{white-space:pre-wrap;overflow-wrap:anywhere;border:1px solid var(--line);padding:.7rem;font-size:.85rem}
small{opacity:.75}.warn{border-left:4px solid #c80;padding-left:.7rem}
`;

export const page = (title: string, body: string): string =>
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title><style>${CSS}</style></head><body><p><a href="/">All MCPs</a> · <a href="/add">Add one</a></p><h1>${esc(title)}</h1>${body}</body></html>`;

export const form = (action: string, csrf: string, inner: string): string =>
  `<form method="post" action="${esc(action)}" autocomplete="off"><input type="hidden" name="csrf" value="${esc(csrf)}">${inner}</form>`;

export interface Row { name: string; state: string; version: string; tools: string; source: string }

export const listPage = (rows: Row[]): string => page("MCPs", rows.length
  ? `<table><tr><th>Name</th><th>Service</th><th>Version</th><th>Tools shown</th><th>Source</th></tr>${rows.map((r) =>
    `<tr><td><a href="/mcp/${esc(r.name)}">${esc(r.name)}</a></td><td>${esc(r.state)}</td><td>${esc(r.version)}</td><td>${esc(r.tools)}</td><td><small>${esc(r.source)}</small></td></tr>`).join("")}</table>`
  : "<p>No MCPs yet.</p>");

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

const action = (d: Detail, csrf: string, verb: string, label: string) => form(`/mcp/${d.name}/${verb}`, csrf, `<button>${label}</button>`);

export function detailPage(d: Detail, csrf: string): string {
  const parts = [`<p>Connector URL for claude.ai:<br><code>${esc(d.connector)}</code></p>`];
  if (d.managed) parts.push(`<p>Service: <b>${esc(d.state)}</b> · version ${esc(d.version)}<br><small>${esc(d.source)}</small></p>`);
  else parts.push(`<p class="warn">Not managed here (${esc(d.why)}). You can look, not change.</p>`);

  if (d.managed) {
    const rows = d.keys.map((k) => `<tr><td><code>${esc(k.name)}</code><br><small>${k.set ? "set" : "empty"}</small></td><td><input type="password" name="value:${esc(k.name)}" autocomplete="new-password" placeholder="${k.set ? "leave blank to keep" : "enter value"}"></td><td><label class="row"><input type="checkbox" name="remove:${esc(k.name)}">remove</label></td></tr>`).join("");
    const fresh = [0, 1, 2].map((i) => `<tr><td><input type="text" name="newkey${i}" placeholder="NEW_KEY"></td><td><input type="password" name="newvalue${i}" autocomplete="new-password" placeholder="value"></td><td></td></tr>`).join("");
    parts.push(`<h2>Keys and settings</h2><p><small>Stored in <code>${esc(d.envFile)}</code> on the gateway host. Values are never shown again.</small></p>${form(`/mcp/${d.name}/keys`, csrf, `<table>${rows}${fresh}</table><button>Save and restart</button>`)}`);
  }

  parts.push("<h2>Tools</h2>");
  if (d.toolsError) parts.push(`<p class="warn">${esc(d.toolsError)}</p>`);
  else if (d.tools) {
    const list = d.tools.map((t) => `<label class="row"><input type="checkbox" name="tool" value="${esc(t.hash)} ${esc(t.name)}"${t.shown ? " checked" : ""}${d.managed ? "" : " disabled"}><span><b>${esc(t.name)}</b> <small>${esc(t.hints)}${t.changed ? " CHANGED since you allowed it" : ""}</small><br><small>${esc(t.description)}</small></span></label>`).join("");
    parts.push(d.managed ? form(`/mcp/${d.name}/tools`, csrf, `<p><small>Checked tools are visible to claude.ai.</small></p>${list}<button>Save tools</button>`) : list);
  }

  parts.push(`<h2>Maintenance</h2>${action(d, csrf, "doctor", "Run checks")}`);
  if (d.managed) {
    parts.push(action(d, csrf, "restart", "Restart"), action(d, csrf, "update", "Update"), action(d, csrf, "rollback", "Roll back"));
    parts.push(`<h2>Remove</h2>${form(`/mcp/${d.name}/remove`, csrf, `<label>Type <b>${esc(d.name)}</b> to confirm<input type="text" name="confirm"></label><label class="row"><input type="checkbox" name="deleteEnv">also delete its keys file</label><button>Remove</button>`)}`);
  }
  return page(d.name, parts.join(""));
}

export const addPage = (csrf: string): string => page("Add an MCP", `
<p class="warn">Its code runs on the gateway host <b>as you, with no sandbox</b>: it can read your files and keys, including the gateway's. Add only code you trust.</p>
${form("/add", csrf, `
<label>Name <small>(lowercase, digits, dashes; part of the URL)</small><input type="text" name="name" required pattern="[a-z0-9][a-z0-9-]{0,30}"></label>
<label>Install from<select name="kind"><option value="git">git repository</option><option value="npm">npm package</option></select></label>
<label>Repository URL or package name<input type="text" name="source" required></label>
<label>Branch, tag or commit <small>(git only, optional)</small><input type="text" name="ref"></label>
<label>Command that starts the server <small>(for example: node src/server.js)</small><input type="text" name="run" required></label>
<label class="row"><input type="checkbox" name="http">the server speaks HTTP itself (otherwise it is a stdio server)</label>
<label>Build command <small>(optional; replaces the default npm install)</small><input type="text" name="install"></label>
<label>Names of the keys it needs <small>(optional, separated by spaces; you enter the values on the next page)</small><input type="text" name="keys"></label>
<label class="row"><input type="checkbox" name="trust" required>I trust this code</label>
<button>Install</button> <small>Installing can take a few minutes. Every tool stays hidden until you check it.</small>
`)}`);

export const resultPage = (title: string, ok: boolean, output: string, back: string): string =>
  page(title, `<p>${ok ? "Done." : "<b>This did not succeed.</b>"}</p><pre>${esc(output)}</pre><p><a href="${esc(back)}">Continue</a></p>`);
