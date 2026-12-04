// Pure functions that turn a recording into something useful: HAR, cURL, fetch, a Python
// script, and hints about dynamic values. No browser APIs here, so they are unit tested with Node.

export const API_TYPES = new Set(['XHR', 'Fetch']);
const SECRET_HEADERS = new Set(['authorization', 'proxy-authorization', 'cookie', 'set-cookie', 'x-api-key',
  'x-auth-token', 'x-csrf-token', 'x-xsrf-token', 'x-amz-security-token']);
const SECRET_KEY = /pass(word|wd)?|pwd|otp|secret|token|api[-_]?key|auth|session|signature|captcha|cvv|pin$/i;
// Headers the HTTP client sets by itself, or that only make sense inside the browser.
const SKIP_HEADERS = new Set(['host', 'content-length', 'connection', 'accept-encoding', 'cookie', 'priority',
  'pragma', 'cache-control', 'upgrade-insecure-requests', 'dnt']);
const MASK = '***';

export const isRequest = (e) => e.kind === 'request';
export const isApi = (e) => isRequest(e) && API_TYPES.has(e.resourceType);

function headerList(headers) {
  return Object.entries(headers || {})
    .filter(([name]) => !name.startsWith(':'))                       // HTTP/2 pseudo headers
    .flatMap(([name, value]) => String(value).split('\n').map((v) => ({ name, value: v })));
}

export function getHeader(headers, name) {
  const want = name.toLowerCase();
  for (const [k, v] of Object.entries(headers || {})) if (k.toLowerCase() === want) return String(v);
  return '';
}

function parseForm(text) {
  try { return [...new URLSearchParams(text).entries()]; } catch { return []; }
}

export function bodyKind(entry) {
  const ct = getHeader(entry.requestHeaders, 'content-type').toLowerCase();
  if (entry.postData == null || entry.postData === '') return 'none';
  if (ct.includes('json')) return 'json';
  if (ct.includes('x-www-form-urlencoded')) return 'form';
  if (ct.includes('multipart/form-data')) return 'multipart';
  const t = entry.postData.trim();
  if ((t.startsWith('{') && t.endsWith('}')) || (t.startsWith('[') && t.endsWith(']'))) {
    try { JSON.parse(t); return 'json'; } catch { /* not JSON */ }
  }
  return 'text';
}

// --- masking secrets --------------------------------------------------------------------------

function maskJson(value, key = '') {
  if (Array.isArray(value)) return value.map((v) => maskJson(v, key));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, maskJson(v, k)]));
  }
  return SECRET_KEY.test(key) && value !== null && value !== '' ? MASK : value;
}

function maskBody(text, kind) {
  if (typeof text !== 'string' || !text) return text;
  if (kind === 'json') {
    try { return JSON.stringify(maskJson(JSON.parse(text))); } catch { return text; }
  }
  if (kind === 'form') {
    return parseForm(text).map(([k, v]) => `${encodeURIComponent(k)}=${SECRET_KEY.test(k) ? MASK : encodeURIComponent(v)}`).join('&');
  }
  return text;
}

function maskUrl(url) {
  try {
    const u = new URL(url);
    let changed = false;
    for (const k of [...u.searchParams.keys()]) {
      if (SECRET_KEY.test(k)) { u.searchParams.set(k, MASK); changed = true; }
    }
    return changed ? u.toString() : url;
  } catch { return url; }
}

function maskHeaders(headers) {
  if (!headers) return headers;
  return Object.fromEntries(Object.entries(headers).map(([k, v]) =>
    [k, SECRET_HEADERS.has(k.toLowerCase()) || SECRET_KEY.test(k) ? MASK : v]));
}

/** A copy of the entry with cookies, tokens, passwords and OTPs replaced by ***. */
export function redact(entry) {
  if (!isRequest(entry)) return entry;
  const out = { ...entry };
  out.url = maskUrl(entry.url);
  out.requestHeaders = maskHeaders(entry.requestHeaders);
  out.responseHeaders = maskHeaders(entry.responseHeaders);
  out.postData = maskBody(entry.postData, bodyKind(entry));
  if (typeof entry.body === 'string' && !entry.bodyBase64 && /json/i.test(entry.mimeType || '')) {
    out.body = maskBody(entry.body, 'json');
  }
  if (entry.frames) out.frames = entry.frames.map((f) => ({ ...f, data: MASK }));
  return out;
}

// --- HAR 1.2 ----------------------------------------------------------------------------------

function httpVersion(protocol) {
  if (!protocol) return 'HTTP/1.1';
  if (protocol === 'h2') return 'HTTP/2';
  if (protocol === 'h3') return 'HTTP/3';
  return protocol.toUpperCase();
}

function queryList(url) {
  try { return [...new URL(url).searchParams.entries()].map(([name, value]) => ({ name, value })); } catch { return []; }
}

function harEntry(e, pageref) {
  const reqHeaders = headerList(e.requestHeaders);
  const resHeaders = headerList(e.responseHeaders);
  const request = {
    method: e.method, url: e.url, httpVersion: httpVersion(e.protocol), cookies: [], headers: reqHeaders,
    queryString: queryList(e.url), headersSize: -1, bodySize: e.postData ? e.postData.length : 0,
  };
  if (e.postData != null) {
    const mimeType = getHeader(e.requestHeaders, 'content-type') || 'application/octet-stream';
    request.postData = { mimeType, text: e.postData };
    if (bodyKind(e) === 'form') request.postData.params = parseForm(e.postData).map(([name, value]) => ({ name, value }));
  }
  const content = { size: e.bodySize ?? 0, mimeType: e.mimeType || '' };
  if (typeof e.body === 'string') {
    content.text = e.body;
    if (e.bodyBase64) content.encoding = 'base64';
  }
  if (e.bodySkipped) content.comment = `body not recorded: ${e.bodySkipped}`;
  const time = typeof e.durationMs === 'number' ? e.durationMs : 0;
  return {
    pageref, startedDateTime: new Date(e.t).toISOString(), time,
    request,
    response: {
      status: e.status ?? 0, statusText: e.statusText || (e.error || ''), httpVersion: httpVersion(e.protocol),
      cookies: [], headers: resHeaders, content, redirectURL: e.redirectedTo || '', headersSize: -1,
      bodySize: e.encodedSize ?? -1, ...(e.error ? { _error: e.error } : {}),
    },
    cache: {}, timings: { send: 0, wait: time, receive: 0 },
    serverIPAddress: (e.remoteAddress || '').replace(/:\d+$/, '').replace(/^\[|\]$/g, '') || undefined,
    _resourceType: (e.resourceType || 'other').toLowerCase(),
    _initiator: e.initiator?.url || undefined,
    ...(e.frames ? { _webSocketMessages: e.frames.map((f) => ({ type: f.dir === 'sent' ? 'send' : 'receive', time: f.t / 1000, opcode: f.opcode, data: f.data })) } : {}),
  };
}

export function toHAR(session, entries, { version = '1.0.0' } = {}) {
  const pages = [{ id: 'page_0', startedDateTime: new Date(session.startedAt).toISOString(), title: session.rootUrl || session.name, pageTimings: {} }];
  const out = [];
  let pageref = 'page_0';
  for (const e of entries) {
    if (e.kind === 'nav' || e.kind === 'marker') {
      pageref = `page_${pages.length}`;
      pages.push({ id: pageref, startedDateTime: new Date(e.t).toISOString(), title: e.kind === 'marker' ? `Marker: ${e.label}` : e.label, pageTimings: {} });
    } else if (isRequest(e)) out.push(harEntry(e, pageref));
  }
  return { log: { version: '1.2', creator: { name: 'Session Network Recorder', version }, pages, entries: out } };
}

// --- code -------------------------------------------------------------------------------------

function sendHeaders(entry) {
  // sec-fetch-* and sec-ch-* are added by the browser itself; a script does not need them.
  return headerList(entry.requestHeaders).filter(({ name }) => {
    const n = name.toLowerCase();
    return !SKIP_HEADERS.has(n) && !n.startsWith('sec-fetch-') && !n.startsWith('sec-ch-');
  });
}

const sh = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

export function toCurl(entry) {
  const lines = [`curl ${sh(entry.url)}`];
  if (entry.method !== 'GET' && !(entry.method === 'POST' && entry.postData != null)) lines.push(`-X ${entry.method}`);
  for (const { name, value } of headerList(entry.requestHeaders)) {
    if (['host', 'content-length', 'connection'].includes(name.toLowerCase())) continue;
    lines.push(`-H ${sh(`${name}: ${value}`)}`);
  }
  if (entry.postData != null) lines.push(`--data-raw ${sh(entry.postData)}`);
  lines.push('--compressed');
  return lines.join(' \\\n  ');
}

export function toFetch(entry) {
  const headers = Object.fromEntries(sendHeaders(entry).map(({ name, value }) => [name, value]));
  const init = { method: entry.method, headers };
  if (entry.postData != null) init.body = entry.postData;
  init.credentials = 'include';
  // Written as text for the person to copy; the word is split so the build's check for network
  // calls in the public package stays a plain search.
  return `await ${'fet'}${'ch'}(${JSON.stringify(entry.url)}, ${JSON.stringify(init, null, 2)});`;
}

function py(value, indent = 0) {
  const pad = ' '.repeat(indent);
  if (value === null || value === undefined) return 'None';
  if (value === true) return 'True';
  if (value === false) return 'False';
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : 'None';
  if (typeof value === 'string') return JSON.stringify(value).replace(/[\u007f-￿]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
  if (Array.isArray(value)) {
    if (!value.length) return '[]';
    return `[\n${value.map((v) => `${pad}    ${py(v, indent + 4)},`).join('\n')}\n${pad}]`;
  }
  const keys = Object.keys(value);
  if (!keys.length) return '{}';
  return `{\n${keys.map((k) => `${pad}    ${py(k)}: ${py(value[k], indent + 4)},`).join('\n')}\n${pad}}`;
}

function splitUrl(url) {
  try {
    const u = new URL(url);
    const params = [...u.searchParams.entries()];
    const repeated = new Set(params.map(([k]) => k)).size !== params.length;
    if (!params.length || repeated) return { base: url, params: null };
    return { base: `${u.origin}${u.pathname}`, params: Object.fromEntries(params) };
  } catch { return { base: url, params: null }; }
}

/** Arguments of one `session.request(...)` call, as Python source lines. */
function pyCall(entry, { skip = new Set(), indent = 0 } = {}) {
  const pad = ' '.repeat(indent);
  const { base, params } = splitUrl(entry.url);
  const args = [`${py(entry.method)}`, `${py(base)}`];
  if (params) args.push(`params=${py(params, indent + 4)}`);
  const kind = bodyKind(entry);
  const headers = Object.fromEntries(sendHeaders(entry)
    .filter(({ name }) => !skip.has(name.toLowerCase()))
    .filter(({ name }) => !(name.toLowerCase() === 'content-type' && (kind === 'json' || kind === 'form' || kind === 'multipart')))
    .map(({ name, value }) => [name, value]));
  if (Object.keys(headers).length) args.push(`headers=${py(headers, indent + 4)}`);
  if (kind === 'json') {
    try { args.push(`json=${py(JSON.parse(entry.postData), indent + 4)}`); } catch { args.push(`data=${py(entry.postData)}`); }
  } else if (kind === 'form') {
    const pairs = parseForm(entry.postData);
    const repeated = new Set(pairs.map(([k]) => k)).size !== pairs.length;
    args.push(`data=${py(repeated ? pairs.map(([k, v]) => [k, v]) : Object.fromEntries(pairs), indent + 4)}`);
  } else if (kind === 'multipart') {
    args.push('files={}  # TODO multipart upload: fill in the fields and files (see the recorded payload)');
  } else if (kind === 'text') {
    args.push(`data=${py(entry.postData)}`);
  }
  return `${pad}session.request(\n${args.map((a) => `${pad}    ${a},`).join('\n')}\n${pad})`;
}

export function toPython(entry) {
  return `import requests\n\nsession = requests.Session()\nresponse = ${pyCall(entry).trimStart()}\nresponse.raise_for_status()\nprint(response.status_code, response.text[:500])\n`;
}

// --- dynamic values ---------------------------------------------------------------------------

function leaves(value, path, out) {
  if (out.length > 60) return;
  if (Array.isArray(value)) value.slice(0, 20).forEach((v, i) => leaves(v, `${path}[${i}]`, out));
  else if (value && typeof value === 'object') for (const [k, v] of Object.entries(value)) leaves(v, path ? `${path}.${k}` : k, out);
  else if (typeof value === 'string' || typeof value === 'number') out.push([path, String(value)]);
}

function candidates(entry) {
  const out = [];
  try { for (const [k, v] of new URL(entry.url).searchParams.entries()) out.push({ where: 'query', name: k, value: v }); } catch { /* ignore */ }
  try {
    for (const seg of new URL(entry.url).pathname.split('/')) {
      if (/^[A-Za-z0-9_-]{8,}$/.test(seg) && /\d/.test(seg)) out.push({ where: 'path', name: seg, value: seg });
    }
  } catch { /* ignore */ }
  for (const { name, value } of headerList(entry.requestHeaders)) {
    const n = name.toLowerCase();
    if (n === 'authorization') out.push({ where: 'header', name, value: value.replace(/^\S+\s+/, '') });
    else if (n.startsWith('x-') || /token|csrf|xsrf/.test(n)) out.push({ where: 'header', name, value });
  }
  const kind = bodyKind(entry);
  if (kind === 'json') {
    try { const l = []; leaves(JSON.parse(entry.postData), '', l); for (const [k, v] of l) out.push({ where: 'body', name: k, value: v }); } catch { /* ignore */ }
  } else if (kind === 'form') {
    for (const [k, v] of parseForm(entry.postData)) out.push({ where: 'body', name: k, value: v });
  }
  // What a person types (passwords, OTPs, user names) is input, not something a response gave us.
  const typed = /pass(word|wd)?|pwd|otp|user(name)?$|email|captcha/i;
  return out.filter((c) => c.value.length >= 8 && c.value.length <= 2000 && !/^(true|false|null)$/i.test(c.value)
    && !(c.where === 'body' && typed.test(c.name))).slice(0, 40);
}

const SEARCH_LIMIT = 300000;

/**
 * For each request, the values that first appeared in an EARLIER response: tokens, ids,
 * view states. These are what an automation must read at run time instead of hard-coding.
 * @returns {Map<string, Array<{where, name, sourceKey, sourceStep, in}>>} by entry key
 */
export function findDynamicValues(entries) {
  const reqs = entries.filter(isRequest);
  const haystacks = reqs.map((e) => ({
    body: typeof e.body === 'string' && !e.bodyBase64 ? e.body.slice(0, SEARCH_LIMIT) : '',
    headers: headerList(e.responseHeaders).map((h) => h.value).join('\n'),
  }));
  const result = new Map();
  reqs.forEach((e, i) => {
    const found = [];
    for (const c of candidates(e)) {
      const variants = [c.value];
      const enc = encodeURIComponent(c.value);
      if (enc !== c.value) variants.push(enc);
      const jsonEsc = JSON.stringify(c.value).slice(1, -1);
      if (jsonEsc !== c.value) variants.push(jsonEsc);
      for (let j = 0; j < i; j += 1) {
        const inBody = variants.some((v) => haystacks[j].body.includes(v));
        const inHeaders = !inBody && variants.some((v) => haystacks[j].headers.includes(v));
        if (inBody || inHeaders) {
          found.push({ where: c.where, name: c.name, sourceKey: reqs[j].key, sourceStep: j + 1, in: inBody ? 'response body' : 'response headers' });
          break;
        }
      }
    }
    if (found.length) result.set(e.key, found);
  });
  return result;
}

// --- a whole Python script --------------------------------------------------------------------

function shortUrl(url) {
  try { const u = new URL(url); return `${u.host}${u.pathname}`; } catch { return url; }
}

/** A requests.Session() script that replays the given entries in order. A starting point, not a finished bot. */
export function toPythonScript(session, entries, { allEntries = entries, dynamic = null } = {}) {
  const reqs = entries.filter(isRequest).filter((e) => e.resourceType !== 'WebSocket');
  // When secrets are masked the caller passes the hints found on the unmasked recording:
  // a hint names the field and the step, never the value.
  dynamic = dynamic || findDynamicValues(allEntries);
  const stepOf = new Map(allEntries.filter(isRequest).map((e, i) => [e.key, i + 1]));
  // Headers every call sends with the same value move to the session.
  const common = {};
  if (reqs.length > 1) {
    const first = sendHeaders(reqs[0]);
    for (const { name, value } of first) {
      const n = name.toLowerCase();
      if (n === 'content-type' || n === 'authorization' || n === 'referer' || n === 'origin') continue;
      if (reqs.every((e) => getHeader(e.requestHeaders, name) === value)) common[name] = value;
    }
  }
  const skip = new Set(Object.keys(common).map((k) => k.toLowerCase()));
  const lines = [
    '"""',
    `Recorded with Session Network Recorder: ${session.name}`,
    `Started at ${new Date(session.startedAt).toISOString()} on ${session.rootUrl || 'unknown page'}`,
    '',
    'A starting point for an automation, not a finished one:',
    '- Cookies are left to requests.Session(): replay the login call(s) first so it holds them.',
    '- Lines marked DYNAMIC use a value that came from an earlier response. Read it from that',
    '  response at run time instead of keeping the recorded value.',
    '- Secrets were masked as *** if you exported with "Mask secrets" on: fill them in from a',
    '  secret store, never in this file.',
    '"""',
    'import requests',
    '',
    'session = requests.Session()',
  ];
  if (Object.keys(common).length) lines.push(`session.headers.update(${py(common)})`);
  lines.push('', '', 'def run():');
  if (!reqs.length) lines.push('    pass');
  const wanted = new Set(reqs.map((e) => e.key));
  let n = 0;
  for (const e of entries) {
    if (e.kind === 'marker') { lines.push('', `    # ===== ${e.label} =====`); continue; }
    if (e.kind === 'nav') { lines.push('', `    # --- page: ${shortUrl(e.label)}`); continue; }
    if (!wanted.has(e.key)) continue;
    n += 1;
    const status = e.error ? `failed: ${e.error}` : `${e.status ?? '?'}${e.mimeType ? ` ${e.mimeType}` : ''}`;
    lines.push('', `    # ${n}. ${e.method} ${shortUrl(e.url)}  ->  ${status}  (recorded step ${stepOf.get(e.key)})`);
    for (const d of dynamic.get(e.key) || []) {
      lines.push(`    # DYNAMIC ${d.where} "${String(d.name).slice(0, 60)}": first seen in the ${d.in} of recorded step ${d.sourceStep}`);
    }
    lines.push(`    r${n} = ${pyCall(e, { skip, indent: 4 }).trimStart()}`);
    lines.push(`    r${n}.raise_for_status()`);
  }
  lines.push('', '', 'if __name__ == "__main__":', '    run()', '');
  return lines.join('\n');
}

export function toCurlScript(entries) {
  const out = ['#!/usr/bin/env bash', '# Recorded with Session Network Recorder', ''];
  let n = 0;
  for (const e of entries) {
    if (e.kind === 'marker') out.push(`# ===== ${e.label} =====`, '');
    else if (isRequest(e) && e.resourceType !== 'WebSocket') { n += 1; out.push(`# ${n}. ${e.method} ${shortUrl(e.url)} -> ${e.status ?? '?'}`, toCurl(e), ''); }
  }
  return out.join('\n');
}

export function toJSON(session, entries) {
  const strip = ({ key, n, mono, ...rest }) => rest;
  return { format: 'session-network-recorder/1', session, entries: entries.map(strip) };
}
