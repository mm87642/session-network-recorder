// node --test test/unit.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  redact, toHAR, toCurl, toFetch, toPython, toPythonScript, toCurlScript, toJSON, findDynamicValues, bodyKind,
} from '../src/exporters.js';
import { buildReport, ingestUrl } from '../internal/src/reporter.js';

const T0 = Date.UTC(2026, 0, 5, 10, 0, 0);
const session = { id: 'sess-1', name: 'portal.example.com · test', startedAt: T0, endedAt: T0 + 60000, rootUrl: 'https://portal.example.com/login', stopReason: 'stopped', settings: { bodies: 'api' } };
const TOKEN = 'eyJhbGciOiJIUzI1NiJ9.dG9rZW4tZm9yLXRlc3Q';
const entries = [
  { key: 'sess-1|nav:1', sessionId: 'sess-1', kind: 'nav', n: 1, t: T0 + 10, label: 'https://portal.example.com/login' },
  {
    key: 'sess-1|a', sessionId: 'sess-1', kind: 'request', n: 2, t: T0 + 1000, resourceType: 'XHR', method: 'POST',
    url: 'https://portal.example.com/api/login', durationMs: 120,
    requestHeaders: { ':authority': 'portal.example.com', 'Content-Type': 'application/json', Cookie: 'sid=COOKIESECRET', 'User-Agent': 'UA', Accept: '*/*' },
    postData: JSON.stringify({ username: 'ops@example.com', password: 'Hunter2!pass', otp: '482913' }),
    status: 200, statusText: 'OK', mimeType: 'application/json', protocol: 'h2',
    responseHeaders: { 'content-type': 'application/json', 'set-cookie': 'sid=NEWCOOKIE; Path=/\nx=1' },
    body: JSON.stringify({ accessToken: TOKEN, user: { id: 'USR-00012345' } }), bodySize: 80,
  },
  { key: 'sess-1|marker:3', sessionId: 'sess-1', kind: 'marker', n: 3, t: T0 + 1500, label: 'after login' },
  {
    key: 'sess-1|b', sessionId: 'sess-1', kind: 'request', n: 4, t: T0 + 2000, resourceType: 'Fetch', method: 'GET',
    url: 'https://portal.example.com/api/claims?user=USR-00012345&page=1&api_key=KEY123456789', durationMs: 80,
    requestHeaders: { Authorization: `Bearer ${TOKEN}`, 'User-Agent': 'UA', Accept: '*/*' },
    postData: null, status: 200, statusText: 'OK', mimeType: 'application/json',
    responseHeaders: { 'content-type': 'application/json' }, body: '{"claims":[]}', bodySize: 13,
  },
  {
    key: 'sess-1|c', sessionId: 'sess-1', kind: 'request', n: 5, t: T0 + 3000, resourceType: 'XHR', method: 'POST',
    url: 'https://files.example.net/upload', durationMs: 40,
    requestHeaders: { 'content-type': 'application/x-www-form-urlencoded', 'User-Agent': 'UA', Accept: '*/*' },
    postData: 'claim=42&note=it%27s+fine&csrf_token=abc123abc123', status: 500, statusText: 'Server Error', mimeType: 'text/plain',
    responseHeaders: {}, body: 'boom', bodySize: 4,
  },
];
const [, login, , claims, upload] = entries;

test('bodyKind', () => {
  assert.equal(bodyKind(login), 'json');
  assert.equal(bodyKind(claims), 'none');
  assert.equal(bodyKind(upload), 'form');
});

test('redact masks cookies, tokens, passwords and OTPs but keeps the shape', () => {
  const text = JSON.stringify(entries.map(redact));
  for (const secret of ['COOKIESECRET', 'NEWCOOKIE', 'Hunter2!pass', '482913', TOKEN, 'KEY123456789', 'abc123abc123']) {
    assert.ok(!text.includes(secret), `leaked ${secret}`);
  }
  const r = redact(login);
  assert.deepEqual(JSON.parse(r.postData), { username: 'ops@example.com', password: '***', otp: '***' });
  assert.equal(JSON.parse(r.body).user.id, 'USR-00012345');
  assert.match(redact(upload).postData, /claim=42&note=it's%20fine&csrf_token=\*\*\*/);
  assert.equal(login.requestHeaders.Cookie, 'sid=COOKIESECRET', 'the original is untouched');
});

test('HAR is well formed', () => {
  const har = toHAR(session, entries, { version: '1.0.0' });
  assert.equal(har.log.version, '1.2');
  assert.equal(har.log.entries.length, 3);
  const e = har.log.entries[0];
  assert.equal(e.request.method, 'POST');
  assert.equal(e.request.httpVersion, 'HTTP/2');
  assert.ok(!e.request.headers.some((h) => h.name.startsWith(':')));
  assert.equal(e.request.postData.mimeType, 'application/json');
  assert.equal(e.response.content.text, login.body);
  assert.equal(e.response.headers.filter((h) => h.name === 'set-cookie').length, 2);
  assert.equal(har.log.entries[1].pageref, har.log.pages.find((p) => p.title === 'Marker: after login').id);
  assert.deepEqual(har.log.entries[1].request.queryString[0], { name: 'user', value: 'USR-00012345' });
  assert.equal(har.log.entries[2].request.postData.params.length, 3);
});

test('cURL quotes safely', () => {
  const curl = toCurl({ ...upload, postData: "a='b'" });
  assert.match(curl, /^curl 'https:\/\/files\.example\.net\/upload'/);
  assert.ok(curl.includes(`--data-raw 'a='\\''b'\\'''`));
  assert.ok(!toCurl(claims).includes('-X'));
});

test('fetch and single-call Python', () => {
  assert.match(toFetch(login), /"method": "POST"/);
  const py = toPython(login);
  assert.match(py, /session\.request\(\n {4}"POST",\n {4}"https:\/\/portal\.example\.com\/api\/login",/);
  assert.match(py, /json=\{/);
  assert.ok(!py.includes('Cookie'), 'cookies are left to the session');
});

test('dynamic values are traced to the response they came from', () => {
  const dyn = findDynamicValues(entries);
  const hits = dyn.get('sess-1|b');
  assert.ok(hits.some((d) => d.where === 'header' && d.name === 'Authorization' && d.sourceStep === 1 && d.in === 'response body'));
  assert.ok(hits.some((d) => d.where === 'query' && d.name === 'user' && d.sourceStep === 1));
  assert.ok(!dyn.has('sess-1|a'));
});

test('Python script: ordered steps, shared headers, markers, dynamic hints', () => {
  const script = toPythonScript(session, entries);
  assert.match(script, /session\.headers\.update\(\{\n {4}"User-Agent": "UA",\n {4}"Accept": "\*\/\*",\n\}\)/);
  assert.match(script, /# ===== after login =====/);
  assert.match(script, /# DYNAMIC header "Authorization": first seen in the response body of recorded step 1/);
  assert.match(script, /params=\{\n {12}"user": "USR-00012345",/);
  assert.match(script, /data=\{\n {12}"claim": "42",/);
  assert.ok(script.indexOf('r1 = ') < script.indexOf('r2 = ') && script.indexOf('r2 = ') < script.indexOf('r3 = '));
  // Masked export keeps the hints (found on the unmasked recording) and drops the values.
  const masked = toPythonScript(session, entries.map(redact), { allEntries: entries, dynamic: findDynamicValues(entries) });
  assert.match(masked, /# DYNAMIC header "Authorization"/);
  assert.ok(!masked.includes(TOKEN) && !masked.includes('Hunter2!pass'));
});

test('cURL script and JSON export', () => {
  assert.match(toCurlScript(entries), /# 3\. POST files\.example\.net\/upload -> 500/);
  const json = toJSON(session, entries);
  assert.equal(json.entries.length, 5);
  assert.ok(!('key' in json.entries[1]));
});

test('AI Monitor report carries counts only: no path, query, header, cookie or body', () => {
  const report = buildReport(session, entries, { includeHosts: true, version: '1.0.0' });
  const text = JSON.stringify(report);
  for (const leak of ['/api/login', '/api/claims', 'upload', 'USR-00012345', 'page=1', 'KEY123456789', TOKEN, 'COOKIESECRET',
    'NEWCOOKIE', 'Hunter2', '482913', 'ops@example.com', 'after login', 'boom', 'accessToken', 'User-Agent']) {
    assert.ok(!text.includes(leak), `report leaked ${leak}`);
  }
  assert.equal(report.schema, 'agent-telemetry/v1');
  assert.deepEqual(report.events.map((e) => e.type), ['run_start', 'log_event', 'log_event', 'log_event', 'run_end']);
  const hosts = report.events.filter((e) => e.event_key === 'host-summary');
  assert.deepEqual(hosts.map((e) => e.fields.host), ['portal.example.com', 'files.example.net']);
  assert.equal(hosts[1].items_failed, 1);
  const summary = report.events.find((e) => e.event_key === 'recording-summary');
  assert.deepEqual(summary.fields, { duration_s: '60', api_calls: '3', hosts: '2', markers: '1', pages: '1', bodies: 'api' });
  assert.equal(summary.items_total, 3);
  // Every key and value fits AI Monitor's ingest limits.
  for (const e of report.events) {
    assert.match(e.client_event_id, /^[A-Za-z0-9._:-]+$/);
    for (const [k, v] of Object.entries(e.fields || {})) { assert.match(k, /^[a-z][a-z0-9_]*$/); assert.ok(v.length <= 128); }
  }
  const noHosts = JSON.stringify(buildReport(session, entries, { includeHosts: false }));
  assert.ok(!noHosts.includes('example.com') && !noHosts.includes('example.net'));
});

test('odd host names never carry anything else', () => {
  const odd = [{ kind: 'request', resourceType: 'XHR', url: 'not a url', status: 200 },
    { kind: 'request', resourceType: 'XHR', url: 'https://user:pw@EXAMPLE.com:8443/x?y=1', status: 200 }];
  const text = JSON.stringify(buildReport(session, odd, { includeHosts: true }));
  assert.ok(text.includes('"host":"other"') && text.includes('"host":"example.com:8443"'));
  assert.ok(!text.includes('pw') && !text.includes('user:'));
});

test('ingest address must be https', () => {
  assert.equal(ingestUrl('https://ai-monitor.example.com/anything'), 'https://ai-monitor.example.com/v1/ingest');
  assert.throws(() => ingestUrl('http://ai-monitor.example.com'));
});

test('send: posts the summary with the key; failures come back as a result, never an exception', async () => {
  const { send } = await import('../internal/src/reporter.js');
  const report = buildReport(session, entries, { includeHosts: true });
  const real = globalThis.fetch;
  const calls = [];
  try {
    globalThis.fetch = async (url, init) => { calls.push({ url, init }); return new Response(JSON.stringify({ accepted: [], rejected: [] }), { status: 200 }); };
    const ok = await send({ baseUrl: 'https://ai-monitor.example.com', apiKey: 'at_key' }, report);
    assert.deepEqual([ok.ok, calls[0].url, calls[0].init.headers.authorization, calls[0].init.credentials],
      [true, 'https://ai-monitor.example.com/v1/ingest', 'Bearer at_key', 'omit']);
    assert.deepEqual(JSON.parse(calls[0].init.body), report);
    globalThis.fetch = async () => new Response('', { status: 401 });
    assert.deepEqual(await send({ baseUrl: 'https://x.example.com', apiKey: 'bad' }, report), { ok: false, status: 401, message: 'AI Monitor answered HTTP 401' });
    globalThis.fetch = async () => { throw new TypeError('network down'); };
    assert.equal((await send({ baseUrl: 'https://x.example.com', apiKey: 'k' }, report)).ok, false);
    globalThis.fetch = async () => new Response(JSON.stringify({ rejected: [{ client_event_id: 'a' }] }), { status: 200 });
    assert.equal((await send({ baseUrl: 'https://x.example.com', apiKey: 'k' }, report)).message, '1 event(s) were rejected');
    assert.equal((await send({ baseUrl: 'http://x.example.com', apiKey: 'k' }, report)).ok, false);   // not https: never sent
  } finally { globalThis.fetch = real; }
});
