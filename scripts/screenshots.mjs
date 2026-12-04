// Makes the 1280x800 store screenshots in store/, by recording a made-up demo portal in a
// real Chromium.   CHROME_PATH=/path/to/chromium node scripts/screenshots.mjs
import http from 'node:http';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ext = path.join(repo, 'dist', 'extension');
const out = path.join(repo, 'store');
if (!fs.existsSync(ext)) throw new Error('Run `python3 scripts/build.py` first.');
fs.mkdirSync(out, { recursive: true });

// Everything below is invented demo data.
const PAGE = `<!doctype html><title>Demo claims portal</title><link rel="stylesheet" href="/app.css">
<h1>Demo claims portal</h1>
<button id="login">Sign in</button> <button id="open">Open claim</button> <button id="letter">Download letter</button>
<pre id="log"></pre><script src="/app.js"></script>`;
const APP = `
let token = null, member = null, claim = null;
const log = (t) => { document.getElementById('log').textContent = t; };
const api = (url, init = {}) => fetch(url, { ...init, headers: { 'x-portal-client': 'web-4.2', ...(token ? { authorization: 'Bearer ' + token } : {}), ...(init.headers || {}) } });
document.getElementById('login').onclick = async () => {
  const r = await api('/api/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'demo.agent', password: 'correct-horse-battery', otp: '204816' }) });
  ({ accessToken: token } = await r.json());
  member = await (await api('/api/members/me')).json();
  log('signed in');
};
document.getElementById('open').onclick = async () => {
  const list = await (await api('/api/claims?memberId=' + member.memberId + '&status=open&page=1')).json();
  claim = list.claims[0];
  await api('/api/claims/' + claim.claimId + '/documents');
  await api('/api/claims/' + claim.claimId + '/timeline');
  log('claim open');
};
document.getElementById('letter').onclick = async () => {
  const body = new URLSearchParams({ claimId: claim.claimId, letterType: 'settlement', csrf_token: member.csrf });
  await api('/api/letters/request', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body });
  await api('/api/letters/' + claim.claimId + '/status');
  log('letter ready');
};`;
const json = (res, data, extra = {}) => { res.writeHead(200, { 'content-type': 'application/json', ...extra }); res.end(JSON.stringify(data)); };
const site = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  req.resume();
  req.on('end', () => {
    const p = url.pathname;
    if (p === '/login') { res.writeHead(200, { 'content-type': 'text/html' }); res.end(PAGE); }
    else if (p === '/app.css') { res.writeHead(200, { 'content-type': 'text/css' }); res.end('body{font:16px system-ui;margin:40px}button{padding:8px 14px;margin-right:8px}'); }
    else if (p === '/app.js') { res.writeHead(200, { 'content-type': 'text/javascript' }); res.end(APP); }
    else if (p === '/api/auth/login') json(res, { accessToken: 'demo.eyJhbGciOiJIUzI1NiJ9.c2Vzc2lvbi1mb3ItZGVtbw', expiresIn: 1800 }, { 'set-cookie': 'PORTALSESSION=9f2c41d7a0b34e55; Path=/; HttpOnly' });
    else if (p === '/api/members/me') json(res, { memberId: 'MBR-0048213', name: 'Asha Demo', employer: 'Example Corp', csrf: 'csrf-7d1f0a52c9e84b' });
    else if (p === '/api/claims') json(res, { page: 1, total: 1, claims: [{ claimId: 'CLM-2048117', status: 'Query raised', claimedAmount: 48250, hospital: 'City Care Hospital' }] });
    else if (p.endsWith('/documents')) json(res, { documents: [{ name: 'Discharge summary.pdf', status: 'Received' }, { name: 'Final bill.pdf', status: 'Received' }, { name: 'Cancelled cheque.jpg', status: 'Pending' }] });
    else if (p.endsWith('/timeline')) json(res, { events: [{ at: '2026-01-04', text: 'Claim registered' }, { at: '2026-01-09', text: 'Query raised: bank proof' }] });
    else if (p === '/api/letters/request') json(res, { requestId: 'LTR-88120', state: 'queued' });
    else if (p.endsWith('/status')) json(res, { requestId: 'LTR-88120', state: 'ready', downloadPath: '/api/letters/LTR-88120/file' });
    else { res.writeHead(404, { 'content-type': 'text/plain' }); res.end('not found'); }
  });
});
await new Promise((r) => site.listen(0, '127.0.0.1', r));
const HOST = 'portal.example.test';
const siteUrl = `http://${HOST}:${site.address().port}/login`;

const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'snr-shots-'));
const context = await chromium.launchPersistentContext(profile, {
  executablePath: process.env.CHROME_PATH || undefined,
  channel: process.env.CHROME_PATH ? undefined : 'chromium',
  headless: true,
  args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`, `--host-resolver-rules=MAP ${HOST} 127.0.0.1`],
  viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1, colorScheme: 'light',
});
try {
  const sw = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker', { timeout: 15000 });
  const page = (p) => `chrome-extension://${new URL(sw.url()).host}/${p}`;
  const target = context.pages()[0];
  await target.goto(siteUrl);
  const control = await context.newPage();
  await control.goto(page('viewer/viewer.html'));
  const send = (msg) => control.evaluate((m) => chrome.runtime.sendMessage(m), msg);
  const tabId = await control.evaluate(async () => {
    const me = await chrome.tabs.getCurrent();
    return (await chrome.tabs.query({})).find((t) => t.id !== me.id).id;
  });
  const shot = async (p, name) => {
    await p.waitForTimeout(500);   // let layout settle, or the capture can show a stale frame
    await p.screenshot({ path: path.join(out, name), animations: 'disabled' });
    console.log(`store/${name}`);
  };
  const step = async (label, button, done) => {
    await send({ type: 'marker', label });
    await target.click(button);
    await target.waitForFunction((t) => document.getElementById('log').textContent === t, done);
    await target.waitForTimeout(250);
  };

  await send({ type: 'start', tabId, settings: { bodies: 'api', reloadOnStart: true } });
  await target.waitForLoadState('load');
  await target.waitForSelector('#login');
  await target.waitForTimeout(300);
  await step('Sign in', '#login', 'signed in');
  await step('Open the claim', '#open', 'claim open');

  // 4. The popup while a recording is running, shown large on a plain background.
  const popup = await context.newPage();
  await popup.goto(page('popup/popup.html'));
  await popup.waitForSelector('#active:not([hidden])');
  await popup.fill('#markerLabel', 'Download the letter');
  await popup.evaluate(() => {
    document.getElementById('addTab').hidden = true;
    document.getElementById('tabNote').textContent = 'This tab is being recorded.';
    document.documentElement.style.cssText = 'height:100%;background:#eef1f5;display:grid;place-items:center';
    document.body.style.cssText = 'zoom:1.9;border-radius:10px;box-shadow:0 10px 40px rgba(0,0,0,.18);overflow:hidden';
  });
  await shot(popup, 'screenshot-4-popup.png');
  await popup.close();

  await step('Download the letter', '#letter', 'letter ready');
  const { result } = await send({ type: 'stop' });
  await control.evaluate(async (id) => {
    const db = await import('../src/db.js');
    const s = await db.getSession(id);
    s.name = 'Demo claims portal · letter download';
    await db.putSession(s);
  }, result.sessionId);

  await control.goto(page(`viewer/viewer.html?session=${result.sessionId}`));
  await control.waitForSelector('#rows tr.req');
  await shot(control, 'screenshot-1-recording.png');
  await control.locator('#rows tr.req', { hasText: '/api/claims?memberId' }).click();
  await shot(control, 'screenshot-2-dynamic-values.png');
  await control.locator('.tabs button[data-tab="response"]').click();
  await shot(control, 'screenshot-3-response.png');
  await control.locator('#rows tr.req', { hasText: '/api/letters/request' }).click();
  await control.locator('.tabs button[data-tab="code"]').click();
  await shot(control, 'screenshot-5-code.png');
} finally {
  await context.close();
  site.close();
  fs.rmSync(profile, { recursive: true, force: true });
}
