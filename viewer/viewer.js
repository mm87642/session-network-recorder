// The recordings page: browse a recording, inspect a call, export. Reads IndexedDB directly;
// nothing here talks to the network. Recorded text is only ever put in the page with
// textContent, never as HTML.

import * as db from '../src/db.js';
import {
  isRequest, redact, toHAR, toCurl, toFetch, toPython, toPythonScript, toCurlScript, toJSON,
  findDynamicValues, bodyKind,
} from '../src/exporters.js';

const $ = (id) => document.getElementById(id);
const MAX_ROWS = 5000;
const view = { sessions: [], session: null, entries: [], shown: [], dynamic: new Map(), step: new Map(),
  type: 'api', search: '', selected: new Set(), open: null, tab: 'headers' };

function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === 'class') el.className = v;
    else if (k === 'text') el.textContent = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (v !== false && v != null) el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) if (c != null) el.append(c);
  return el;
}

let toastTimer = null;
function toast(text) {
  $('toast').textContent = text;
  $('toast').hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { $('toast').hidden = true; }, 1800);
}

async function copy(text, what = 'Copied') {
  try { await navigator.clipboard.writeText(text); toast(what); } catch { toast('Could not copy'); }
}

function download(filename, text, type) {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = h('a', { href: url, download: filename });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

const fmtSize = (n) => (n == null ? '' : n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} kB` : `${(n / 1048576).toFixed(1)} MB`);
const fmtOffset = (ms) => `+${(Math.max(0, ms) / 1000).toFixed(ms < 100000 ? 2 : 0)}s`;
const slug = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60) || 'recording';

function typeGroup(e) {
  if (e.resourceType === 'XHR' || e.resourceType === 'Fetch' || e.resourceType === 'EventSource') return 'api';
  if (e.resourceType === 'Document') return 'doc';
  if (e.resourceType === 'WebSocket') return 'ws';
  return 'other';
}

function statusClass(e) {
  if (e.error || (e.status >= 400)) return 'st-bad';
  if (e.status >= 300) return 'st-redirect';
  return e.status ? 'st-ok' : '';
}

// --- sessions ---------------------------------------------------------------------------------

async function loadSessions(pick) {
  view.sessions = await db.listSessions();
  const list = $('sessions');
  list.replaceChildren(...view.sessions.map((s) => h('li', { class: s.id === pick ? 'on' : '', 'data-id': s.id, onclick: () => openSession(s.id) },
    h('div', { class: 's-name', text: s.name, title: s.name }),
    h('div', { class: 's-meta', text: `${new Date(s.startedAt).toLocaleString()} · ${s.endedAt ? `${s.count} requests` : 'recording…'}` }))));
  $('noSessions').hidden = view.sessions.length > 0;
}

async function openSession(id) {
  const session = id ? await db.getSession(id) : null;
  view.session = session;
  view.selected.clear();
  view.open = null;
  $('session').hidden = !session;
  $('empty').hidden = !!session || !view.sessions.length;
  for (const li of $('sessions').children) li.classList.toggle('on', li.dataset.id === id);
  if (!session) return;
  history.replaceState(null, '', `?session=${id}`);
  view.entries = await db.listEntries(id);
  view.dynamic = findDynamicValues(view.entries);
  view.step = new Map(view.entries.filter(isRequest).map((e, i) => [e.key, i + 1]));
  // Tabs are numbered in the order they joined the recording; shown only when there is more than one.
  view.tabNo = new Map((session.tabOrder || []).map((tabId, i) => [tabId, i + 1]));
  for (const e of view.entries) if (e.tabId != null && !view.tabNo.has(e.tabId)) view.tabNo.set(e.tabId, view.tabNo.size + 1);
  $('name').value = session.name;
  const secs = Math.round(((session.endedAt || Date.now()) - session.startedAt) / 1000);
  $('meta').textContent = `${view.entries.filter(isRequest).length} requests · ${secs}s${session.endedAt ? '' : ' · still recording'}`;
  document.title = `${session.name} · Session Network Recorder`;
  renderRows();
  renderDetail();
}

// --- table ------------------------------------------------------------------------------------

function matches(e, q) {
  if (!q) return true;
  const hay = [e.method, e.url, e.status, e.resourceType, e.mimeType, e.postData, e.bodyBase64 ? '' : e.body, e.error]
    .filter((x) => x != null).join('\n').toLowerCase();
  return q.split(/\s+/).every((word) => hay.includes(word));
}

function renderRows() {
  const q = view.search.trim().toLowerCase();
  const shown = [];
  for (const e of view.entries) {
    if (!isRequest(e)) { if (!q) shown.push(e); continue; }
    if (view.type !== 'all' && typeGroup(e) !== view.type) continue;
    if (!matches(e, q)) continue;
    shown.push(e);
  }
  // Drop page and marker rows that have nothing under them.
  view.shown = shown.filter((e, i) => isRequest(e) || e.kind === 'marker' || (shown[i + 1] && isRequest(shown[i + 1])));
  const start = view.session.startedAt;
  const rows = view.shown.slice(0, MAX_ROWS).map((e) => {
    if (e.kind === 'marker') return h('tr', { class: 'marker' }, h('td', { colspan: view.open ? 6 : 9, text: `▸ ${e.label}  (${fmtOffset(e.t - start)})` }));
    const tab = view.tabNo.size > 1 && e.tabId != null ? `Tab ${view.tabNo.get(e.tabId)}` : '';
    if (e.kind === 'nav') return h('tr', { class: 'nav' }, h('td', { colspan: view.open ? 6 : 9, text: `${e.tabAdded ? 'Tab added' : 'Page'}${tab ? ` (${tab})` : ''}: ${e.label}`, title: e.label }));
    let host = ''; let path = e.url;
    try { const u = new URL(e.url); host = u.host; path = `${u.pathname}${u.search}`; } catch { /* keep the raw url */ }
    const dyn = view.dynamic.get(e.key);
    const box = h('input', { type: 'checkbox', 'aria-label': 'Select', onclick: (ev) => { ev.stopPropagation(); toggle(e.key, ev.target.checked); } });
    box.checked = view.selected.has(e.key);
    return h('tr', { class: `req${view.open === e.key ? ' on' : ''}`, 'data-key': e.key, onclick: () => setOpen(e.key) },
      h('td', { class: 'c-sel' }, box),
      h('td', { class: 'c-n', text: view.step.get(e.key) }),
      h('td', { class: 'c-time', text: fmtOffset(e.t - start) }),
      h('td', { class: 'c-method', text: e.method }),
      h('td', { class: `c-status ${statusClass(e)}`, text: e.error ? 'failed' : (e.status ?? (e.unfinished ? 'pending' : '')), title: e.error || e.statusText || '' }),
      h('td', { class: 'c-url', title: e.url }, tab ? h('span', { class: 'tab', text: tab }) : null, path, h('span', { class: 'host', text: `  ${host}` }),
        dyn ? h('span', { class: 'dyn', text: `${dyn.length} dynamic`, title: 'Uses a value that came from an earlier response' }) : null),
      h('td', { class: 'c-type', text: e.resourceType }),
      h('td', { class: 'c-size', text: fmtSize(e.bodySize ?? e.encodedSize) }),
      h('td', { class: 'c-ms', text: e.durationMs ?? '' }));
  });
  $('rows').replaceChildren(...rows);
  const count = view.shown.filter(isRequest).length;
  $('shown').textContent = `${count} shown${view.selected.size ? ` · ${view.selected.size} selected` : ''}${view.shown.length > MAX_ROWS ? ` · first ${MAX_ROWS} rows listed` : ''}`;
  $('noRows').hidden = count > 0;
  $('selectAll').checked = count > 0 && view.shown.filter(isRequest).every((e) => view.selected.has(e.key));
}

function setOpen(key) {
  const had = !!view.open;
  view.open = key;
  if (had !== !!key) renderRows(); else markOpen();   // marker rows span fewer columns when the panel is open
  renderDetail();
}

function markOpen() {
  for (const tr of $('rows').children) tr.classList.toggle('on', tr.dataset.key === view.open);
}

function toggle(key, on) {
  if (on) view.selected.add(key); else view.selected.delete(key);
  renderRows();
}

// --- detail -----------------------------------------------------------------------------------

function pretty(text, mime = '') {
  if (typeof text !== 'string') return '';
  const t = text.trim();
  if (/json/i.test(mime) || t.startsWith('{') || t.startsWith('[')) {
    try { return JSON.stringify(JSON.parse(t), null, 2); } catch { /* show as is */ }
  }
  return text;
}

function kv(obj) {
  const dl = h('dl', { class: 'kv' });
  for (const [k, v] of Object.entries(obj || {})) {
    for (const line of String(v).split('\n')) dl.append(h('dt', { text: k }), h('dd', { class: 'mono', text: line }));
  }
  return dl;
}

function block(title, text, copyLabel = 'Copy') {
  return [h('h3', {}, title, h('button', { text: copyLabel, onclick: () => copy(text) })), h('pre', { text })];
}

function renderDetail() {
  const raw = view.entries.find((e) => e.key === view.open);
  $('detail').hidden = !raw;
  $('session').classList.toggle('detail-open', !!raw);   // the table drops its minor columns to keep the URL readable
  if (!raw) return;
  const e = $('mask').checked ? redact(raw) : raw;
  $('dTitle').textContent = `${view.step.get(raw.key)}. ${e.method} ${e.url}`;
  for (const b of document.querySelectorAll('.tabs button')) b.classList.toggle('on', b.dataset.tab === view.tab);
  const body = $('dBody');
  body.replaceChildren();
  if (view.tab === 'headers') {
    const dyn = view.dynamic.get(raw.key);
    if (dyn) {
      body.append(h('div', { class: 'note' }, 'Dynamic values: read these at run time, do not hard-code them.',
        h('ul', {}, dyn.map((d) => h('li', {}, `${d.where} “${String(d.name).slice(0, 80)}” first appeared in the ${d.in} of `,
          h('a', { text: `step ${d.sourceStep}`, onclick: () => { view.open = d.sourceKey; view.tab = 'response'; view.type = 'all'; syncChips(); renderRows(); renderDetail(); } }))))));
    }
    body.append(h('h3', { text: 'General' }), kv({
      URL: e.url, Method: e.method,
      Status: e.error ? `failed: ${e.error}` : `${e.status ?? 'no response recorded'} ${e.statusText || ''}`.trim(),
      Type: `${e.resourceType}${e.mimeType ? ` · ${e.mimeType}` : ''}`,
      ...(view.tabNo.size > 1 && e.tabId != null ? { Tab: `Tab ${view.tabNo.get(e.tabId)}` } : {}),
      ...(e.remoteAddress ? { 'Remote address': e.remoteAddress } : {}),
      ...(e.initiator?.url ? { 'Started by': e.initiator.url } : {}),
      ...(e.redirectedTo ? { 'Redirected to': e.redirectedTo } : {}),
      ...(e.fromCache ? { Cache: 'served from the browser cache' } : {}),
      Started: new Date(e.t).toLocaleString(),
    }));
    body.append(h('h3', { text: 'Request headers' }), kv(e.requestHeaders));
    body.append(h('h3', { text: 'Response headers' }), e.responseHeaders ? kv(e.responseHeaders) : h('p', { class: 'muted', text: 'No response was recorded.' }));
  } else if (view.tab === 'payload') {
    let query = [];
    try { query = [...new URL(e.url).searchParams.entries()]; } catch { /* none */ }
    if (query.length) body.append(h('h3', { text: 'Query string' }), kv(Object.fromEntries(query)));
    if (e.postData != null && e.postData !== '') {
      const kind = bodyKind(e);
      if (kind === 'form') {
        try { body.append(h('h3', { text: 'Form fields' }), kv(Object.fromEntries(new URLSearchParams(e.postData).entries()))); } catch { /* raw below */ }
      }
      body.append(...block(`Request body${e.postDataTruncated ? ' (cut at the size limit)' : ''}`, pretty(e.postData, kind === 'json' ? 'json' : '')));
    } else if (!query.length) body.append(h('p', { class: 'muted', text: e.hasPostData ? 'The payload could not be read.' : 'This request has no payload.' }));
  } else if (view.tab === 'response') {
    if (e.frames) {
      body.append(h('h3', { text: `WebSocket messages (${e.frames.length} of ${e.frameCount})` }),
        h('pre', { text: e.frames.map((f) => `${f.dir === 'sent' ? '→' : '←'} ${f.data}`).join('\n') || '(none)' }));
    } else if (typeof e.body === 'string') {
      if (e.bodyBase64) body.append(h('p', { class: 'muted', text: `Binary response (${fmtSize(e.bodySize)}), kept as base64. It is included in HAR and JSON exports.` }));
      else body.append(...block(`Response body${e.bodyTruncated ? ' (cut at the size limit)' : ''}`, pretty(e.body, e.mimeType)));
    } else {
      body.append(h('p', { class: 'muted', text: e.bodySkipped ? `Body not recorded: ${e.bodySkipped}.` : e.error ? `The request failed: ${e.error}.` : 'No response body was recorded.' }));
    }
  } else {
    if (e.resourceType === 'WebSocket') body.append(h('p', { class: 'muted', text: 'Code is generated for HTTP calls only.' }));
    else body.append(...block('Python (requests)', toPython(e)), ...block('cURL', toCurl(e)), ...block('JavaScript (fetch)', toFetch(e)));
  }
}

function syncChips() {
  for (const b of $('chips').children) b.classList.toggle('on', b.dataset.type === view.type);
}

// --- export -----------------------------------------------------------------------------------

function exportNow() {
  const picked = view.selected.size
    ? view.entries.filter((e) => !isRequest(e) || view.selected.has(e.key))
    : view.shown;
  const mask = $('mask').checked;
  const entries = picked.map((e) => (mask ? redact(e) : e));
  const base = slug(view.session.name);
  const kind = $('exportKind').value;
  const version = chrome.runtime.getManifest().version;
  if (!entries.some(isRequest)) { toast('Nothing to export'); return; }
  // Dynamic-value hints come from the unmasked recording; they name the field and step, not the value.
  if (kind === 'python') download(`${base}.py`, toPythonScript(view.session, entries, { allEntries: view.entries, dynamic: view.dynamic }), 'text/x-python');
  else if (kind === 'har') download(`${base}.har`, JSON.stringify(toHAR(view.session, entries, { version }), null, 2), 'application/json');
  else if (kind === 'curl') download(`${base}.sh`, toCurlScript(entries), 'text/x-shellscript');
  else download(`${base}.json`, JSON.stringify(toJSON(view.session, entries), null, 2), 'application/json');
  toast(`Exported ${entries.filter(isRequest).length} requests${mask ? ', secrets masked' : ''}`);
}

// --- events -----------------------------------------------------------------------------------

$('search').addEventListener('input', (ev) => { view.search = ev.target.value; renderRows(); });
$('chips').addEventListener('click', (ev) => {
  const type = ev.target?.dataset?.type;
  if (!type) return;
  view.type = type;
  syncChips();
  renderRows();
});
document.querySelector('.tabs').addEventListener('click', (ev) => {
  const tab = ev.target?.dataset?.tab;
  if (tab) { view.tab = tab; renderDetail(); }
});
$('dClose').addEventListener('click', () => setOpen(null));
$('mask').addEventListener('change', renderDetail);
$('export').addEventListener('click', exportNow);
$('selectAll').addEventListener('change', (ev) => {
  for (const e of view.shown.filter(isRequest)) { if (ev.target.checked) view.selected.add(e.key); else view.selected.delete(e.key); }
  renderRows();
});
$('name').addEventListener('change', async (ev) => {
  const name = ev.target.value.trim();
  if (!name || !view.session) { ev.target.value = view.session?.name || ''; return; }
  view.session.name = name;
  await db.putSession(view.session);
  await loadSessions(view.session.id);
});
$('delete').addEventListener('click', async () => {
  if (!view.session || !confirm(`Delete “${view.session.name}”? This cannot be undone.`)) return;
  await db.deleteSession(view.session.id);
  history.replaceState(null, '', location.pathname);
  await loadSessions();
  await openSession(view.sessions[0]?.id);
});
document.addEventListener('keydown', (ev) => {
  if (ev.target.matches('input, select, textarea') || !view.open) return;
  const reqs = view.shown.filter(isRequest);
  const i = reqs.findIndex((e) => e.key === view.open);
  const next = ev.key === 'ArrowDown' || ev.key === 'j' ? reqs[i + 1] : ev.key === 'ArrowUp' || ev.key === 'k' ? reqs[i - 1] : null;
  if (ev.key === 'Escape') setOpen(null);
  if (!next) return;
  ev.preventDefault();
  setOpen(next.key);
  document.querySelector('#rows tr.on')?.scrollIntoView({ block: 'nearest' });
});

const wanted = new URLSearchParams(location.search).get('session');
await loadSessions(wanted);
await openSession(wanted && view.sessions.some((s) => s.id === wanted) ? wanted : view.sessions[0]?.id);
if (!view.sessions.length) $('empty').hidden = true;
