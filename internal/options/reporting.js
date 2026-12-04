// INTERNAL BUILD ONLY: the AI Monitor part of the Settings page.
import { DEFAULT_REPORTING, buildReport, ingestUrl, send } from '../src/reporter.js';

const $ = (id) => document.getElementById(id);
const version = chrome.runtime.getManifest().version;

function say(text, cls = '') {
  $('reportStatus').textContent = text;
  $('reportStatus').className = cls;
}

function sample(includeHosts) {
  const now = Date.now();
  const session = { id: '00000000-0000-4000-8000-000000000000', startedAt: now - 95000, endedAt: now, stopReason: 'stopped', settings: { bodies: 'api' } };
  const entries = [
    { kind: 'nav' }, { kind: 'marker' },
    { kind: 'request', resourceType: 'Document', url: 'https://portal.example.com/login?next=/home', status: 200, durationMs: 310 },
    { kind: 'request', resourceType: 'XHR', url: 'https://portal.example.com/api/claims/12345?token=secret', status: 200, durationMs: 120 },
    { kind: 'request', resourceType: 'Fetch', url: 'https://api.example.com/v2/session', status: 401, durationMs: 80 },
  ];
  return buildReport(session, entries, { includeHosts, version });
}

async function save() {
  const reporting = {
    enabled: $('enabled').checked, baseUrl: $('baseUrl').value.trim().replace(/\/+$/, ''),
    apiKey: $('apiKey').value.trim(), includeHosts: $('includeHosts').checked,
  };
  if (reporting.enabled) {
    if (!reporting.baseUrl || !reporting.apiKey) throw new Error('Enter the AI Monitor address and a reporting key, or turn reporting off.');
    const origin = new URL(ingestUrl(reporting.baseUrl)).origin;   // throws unless https
    // Chrome asks the person to allow this one address; nothing else is ever contacted.
    const granted = await chrome.permissions.request({ origins: [`${origin}/*`] });
    if (!granted) throw new Error('Chrome did not get permission to contact that address, so reporting stays off.');
  }
  await chrome.storage.local.set({ reporting });
  return reporting;
}

$('saveReporting').addEventListener('click', async () => {
  try { await save(); say('Saved.', 'ok'); } catch (e) { say(e.message, 'error'); }
});

$('test').addEventListener('click', async () => {
  try {
    const reporting = await save();
    if (!reporting.enabled) { say('Saved. Reporting is off, so nothing was sent.'); return; }
    say('Sending…');
    const now = Date.now();
    const session = { id: crypto.randomUUID(), startedAt: now - 1000, endedAt: now, stopReason: 'connection_test', settings: { bodies: 'api' } };
    const result = await send(reporting, buildReport(session, [], { includeHosts: false, version }));
    say(result.ok ? 'AI Monitor accepted the test summary.' : `Not accepted: ${result.message}. Recording still works without it.`, result.ok ? 'ok' : 'error');
  } catch (e) { say(e.message, 'error'); }
});

$('includeHosts').addEventListener('change', () => { $('preview').textContent = JSON.stringify(sample($('includeHosts').checked), null, 2); });

const stored = await chrome.storage.local.get('reporting');
const reporting = { ...DEFAULT_REPORTING, ...(stored.reporting || {}) };
$('enabled').checked = reporting.enabled;
$('baseUrl').value = reporting.baseUrl;
$('apiKey').value = reporting.apiKey;
$('includeHosts').checked = reporting.includeHosts;
$('preview').textContent = JSON.stringify(sample(reporting.includeHosts), null, 2);
