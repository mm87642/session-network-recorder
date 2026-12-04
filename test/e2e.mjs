// End-to-end check in a real Chromium: load the extension, record a small site, read the
// recording back, and send the summary to a fake AI Monitor.
//   CHROME_PATH=/path/to/chrome node test/e2e.mjs
import http from 'node:http';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const root = path.resolve(repo, process.env.EXT_DIR || '.');   // the unpacked extension under test
const hasReporting = fs.existsSync(path.join(root, 'src', 'reporter.js'));
const out = path.join(repo, 'test', 'out');
fs.mkdirSync(out, { recursive: true });

// --- a small site to record ---------------------------------------------------------------------
const PAGE = `<!doctype html><title>Demo portal</title><h1>Demo portal</h1><button id="go">Log in</button><pre id="log"></pre>
<script>
document.getElementById('go').onclick = async () => {
  const r = await fetch('/api/login', { method: 'POST', headers: { 'content-type': 'application/json', 'x-client': 'demo' },
    body: JSON.stringify({ username: 'ops', password: 'Hunter2!pass' }) });
  const { accessToken, userId } = await r.json();
  const c = await fetch('/api/claims?user=' + userId + '&page=1', { headers: { authorization: 'Bearer ' + accessToken } });
  await fetch('/api/missing');
  const x = new XMLHttpRequest(); x.open('POST', '/api/form'); x.setRequestHeader('content-type', 'application/x-www-form-urlencoded');
  x.onload = () => { document.getElementById('log').textContent = 'done ' + (c.status); }; x.send('claim=42&otp=482913');
};
</script>`;
const site = http.createServer((req, res) => {
  let body = '';
  req.on('data', (d) => { body += d; });
  req.on('end', () => {
    if (req.url === '/') { res.writeHead(200, { 'content-type': 'text/html' }); res.end(PAGE); }
    else if (req.url === '/api/login') { res.writeHead(200, { 'content-type': 'application/json', 'set-cookie': 'sid=COOKIE-12345678; Path=/; HttpOnly' }); res.end(JSON.stringify({ accessToken: 'tok_abcdef1234567890', userId: 'USR-00012345' })); }
    else if (req.url.startsWith('/api/claims')) { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ claims: [{ id: 1, status: 'Settled' }] })); }
    else if (req.url === '/api/form') { res.writeHead(200, { 'content-type': 'text/plain' }); res.end(`got ${body}`); }
    else { res.writeHead(404, { 'content-type': 'text/plain' }); res.end('nope'); }
  });
});
await new Promise((r) => site.listen(0, '127.0.0.1', r));
const siteUrl = `http://127.0.0.1:${site.address().port}/`;

// --- a fake AI Monitor (plain http; the test relaxes the https rule for it) -----------------------
const received = [];
let monitorMode = 'ok';
const monitor = http.createServer((req, res) => {
  let body = '';
  req.on('data', (d) => { body += d; });
  req.on('end', () => {
    if (req.method === 'OPTIONS') { res.writeHead(204, { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*' }); res.end(); return; }
    if (monitorMode === 'down') { res.writeHead(503); res.end(); return; }
    received.push({ url: req.url, auth: req.headers.authorization, body: JSON.parse(body) });
    res.writeHead(200, { 'content-type': 'application/json', 'access-control-allow-origin': '*' });
    res.end(JSON.stringify({ accepted: JSON.parse(body).events.map((e) => e.client_event_id), duplicates: [], rejected: [] }));
  });
});
await new Promise((r) => monitor.listen(0, '127.0.0.1', r));

// --- browser --------------------------------------------------------------------------------------
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'snr-e2e-'));
const context = await chromium.launchPersistentContext(profile, {
  executablePath: process.env.CHROME_PATH || undefined,
  channel: process.env.CHROME_PATH ? undefined : 'chromium',
  headless: true,
  args: [`--disable-extensions-except=${root}`, `--load-extension=${root}`],
  viewport: { width: 1400, height: 800 },
});
let failed = false;
try {
  const sw = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker', { timeout: 15000 });
  const extId = new URL(sw.url()).host;
  const ext = (p) => `chrome-extension://${extId}/${p}`;

  const target = context.pages()[0] || await context.newPage();   // the only other tab, so it is easy to find
  await target.goto(siteUrl);
  const control = await context.newPage();
  await control.goto(ext('viewer/viewer.html'));
  const send = (msg) => control.evaluate((m) => chrome.runtime.sendMessage(m), msg);
  const targetTabId = await control.evaluate(async (url) => {
    const me = await chrome.tabs.getCurrent();
    const tabs = await chrome.tabs.query({});
    return tabs.find((t) => t.id !== me.id && (t.url === undefined || t.url === url) && !String(t.url || '').startsWith('chrome-extension'))?.id
      ?? tabs.find((t) => t.id !== me.id).id;
  }, siteUrl);

  async function record({ reporting }) {
    await control.evaluate((r) => chrome.storage.local.set({ reporting: r }), reporting);
    let res = await send({ type: 'start', tabId: targetTabId, settings: { bodies: 'api', reloadOnStart: true } });
    assert.ok(res.ok && res.result.recording, `start failed: ${JSON.stringify(res)}`);
    await target.waitForLoadState('load');
    await target.waitForSelector('#go');
    await target.waitForTimeout(300);
    await send({ type: 'marker', label: 'before login' });
    await target.click('#go');
    await target.waitForFunction(() => document.getElementById('log').textContent.startsWith('done'));
    await target.waitForTimeout(400);
    res = await send({ type: 'stop' });
    assert.ok(res.ok && res.result.sessionId, `stop failed: ${JSON.stringify(res)}`);
    assert.equal(res.result.recording, false);
    return res.result.sessionId;
  }

  // 1. Record with reporting off: everything is captured, nothing is sent.
  const first = await record({ reporting: { enabled: false } });
  const data = await control.evaluate(async (id) => {
    const db = await import('../src/db.js');
    return { session: await db.getSession(id), entries: await db.listEntries(id) };
  }, first);
  const reqs = data.entries.filter((e) => e.kind === 'request');
  const by = (frag) => reqs.find((e) => e.url.includes(frag));
  if (process.env.DEBUG_E2E) console.log(JSON.stringify(data.session), '\n', data.entries.map((e) => `${e.kind} ${e.resourceType || ''} ${e.method || ''} ${e.url || e.label} ${e.status ?? ''} ${e.durationMs ?? ''} body=${typeof e.body} ${e.bodySkipped || ''} ${e.error || ''}`).join('\n'));
  assert.ok(data.session.endedAt && data.session.count >= 5, 'session closed with a count');
  assert.ok(data.entries.some((e) => e.kind === 'nav'), 'page navigation recorded');
  assert.ok(data.entries.some((e) => e.kind === 'marker' && e.label === 'before login'), 'marker recorded');
  const doc = reqs.find((e) => e.resourceType === 'Document');
  assert.ok(doc && doc.status === 200 && doc.body.includes('Demo portal'), 'the reloaded page and its body');
  const login = by('/api/login');
  assert.equal(login.method, 'POST');
  assert.deepEqual(JSON.parse(login.postData), { username: 'ops', password: 'Hunter2!pass' });
  assert.equal(JSON.parse(login.body).userId, 'USR-00012345');
  assert.ok(Object.entries(login.responseHeaders).some(([k, v]) => k.toLowerCase() === 'set-cookie' && v.includes('COOKIE-12345678')), 'raw Set-Cookie captured');
  assert.ok(Object.keys(login.requestHeaders).some((k) => k.toLowerCase() === 'x-client'));
  const claims = by('/api/claims');
  assert.ok(Object.entries(claims.requestHeaders).some(([k, v]) => k.toLowerCase() === 'authorization' && v === 'Bearer tok_abcdef1234567890'));
  assert.ok(Object.entries(claims.requestHeaders).some(([k, v]) => k.toLowerCase() === 'cookie' && v.includes('COOKIE-12345678')), 'real Cookie header captured');
  assert.equal(JSON.parse(claims.body).claims[0].status, 'Settled');
  assert.equal(by('/api/missing').status, 404);
  const form = by('/api/form');
  assert.equal(form.postData, 'claim=42&otp=482913');
  assert.equal(form.body, 'got claim=42&otp=482913');
  assert.ok(reqs.every((e) => typeof e.durationMs === 'number'), 'every request has a duration');
  assert.equal(received.length, 0, 'nothing sent while reporting is off');
  assert.equal((await send({ type: 'getState' })).result.recording, false);

  // 2. The recordings page shows it, finds the dynamic values, and builds the exports.
  await control.goto(ext(`viewer/viewer.html?session=${first}`));
  await control.waitForSelector('#rows tr.req');
  assert.equal(await control.locator('#rows tr.req').count(), 4, 'API filter shows the four calls');
  assert.equal(await control.locator('#rows tr.marker').count(), 1);
  await control.locator('#rows tr.req', { hasText: '/api/claims' }).click();
  assert.match(await control.locator('#dBody .note').innerText(), /authorization.*step/is);
  await control.locator('.tabs button[data-tab="response"]').click();
  assert.match(await control.locator('#dBody pre').innerText(), /"status": "Settled"/);
  await control.locator('.tabs button[data-tab="code"]').click();
  const code = await control.locator('#dBody').innerText();
  assert.ok(code.includes('session.request(') && code.includes('curl ') && code.includes('await fetch('));
  assert.ok(!code.includes('tok_abcdef1234567890'), 'Mask secrets is on by default in the viewer');
  await control.screenshot({ path: path.join(out, 'viewer.png') });
  for (const [kind, ext2, expect] of [['python', '.py', 'r4.raise_for_status()'], ['har', '.har', '"version": "1.2"'], ['curl', '.sh', '--data-raw'], ['json', '.json', 'session-network-recorder/1']]) {
    await control.selectOption('#exportKind', kind);
    const [dl] = await Promise.all([control.waitForEvent('download'), control.click('#export')]);
    assert.ok(dl.suggestedFilename().endsWith(ext2), dl.suggestedFilename());
    const file = path.join(out, `export${ext2}`);
    await dl.saveAs(file);
    const text = fs.readFileSync(file, 'utf8');
    assert.ok(text.includes(expect), `${kind} export looks wrong`);
    assert.ok(!text.includes('Hunter2!pass') && !text.includes('COOKIE-12345678') && !text.includes('tok_abcdef1234567890'), `${kind} export leaked a secret`);
    if (kind === 'python') assert.match(text, /# DYNAMIC header "authorization"/i);
  }

  // 3. The popup and settings pages load without errors.
  for (const p of ['popup/popup.html', 'options/options.html']) {
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(String(e)));
    await page.goto(ext(p));
    await page.waitForTimeout(400);
    assert.deepEqual(errors, [], `${p} has script errors`);
    await page.screenshot({ path: path.join(out, `${path.basename(p, '.html')}.png`) });
    if (p.startsWith('options')) {
      if (hasReporting) assert.match(await page.locator('#preview').textContent(), /recording-summary/);
      else assert.ok(!(await page.content()).includes('AI Monitor'), 'the public build does not mention AI Monitor');
    }
    await page.close();
  }

  // 4. Reporting switched on but AI Monitor unusable (refused address, then a server that is down):
  //    recording works exactly the same, and the session says the summary was not reported.
  //    (What a successful report contains is covered by the unit tests.)
  const monitorUrl = `http://127.0.0.1:${monitor.address().port}`;
  for (const [mode, baseUrl] of [['ok', monitorUrl], ['down', monitorUrl.replace('http:', 'https:')]]) {
    monitorMode = mode;
    const id = await record({ reporting: { enabled: true, baseUrl, apiKey: 'at_test_key', includeHosts: true } });
    await control.waitForTimeout(1500);
    const got = await control.evaluate(async (sid) => {
      const db = await import('../src/db.js');
      return { session: await db.getSession(sid), n: (await db.listEntries(sid)).filter((e) => e.kind === 'request').length };
    }, id);
    assert.ok(got.n >= 5 && got.session.endedAt, 'recorded normally while AI Monitor was unusable');
    if (hasReporting) assert.equal(got.session.report.ok, false);
    else assert.equal(got.session.report, undefined, 'the public build never tries to report, whatever is in storage');
  }
  assert.equal(received.length, 0, 'a plain-http AI Monitor address is never contacted');
  console.log(`OK (${path.relative(repo, root) || 'repo root'}, ${hasReporting ? 'with' : 'no'} AI Monitor code): ${reqs.length} requests recorded; exports and pages checked`);
} catch (e) {
  failed = true;
  console.error(e);
} finally {
  await context.close();
  site.close(); monitor.close();
  fs.rmSync(profile, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
