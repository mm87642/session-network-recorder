// Optional: tell AI Monitor that a recording happened. OFF unless the person turns it on.
//
// The recording itself (URLs, headers, cookies, payloads, responses) never leaves this computer.
// What is reported is a summary made only of counts and timings, and, if the person allows it,
// the host names that were called. `buildReport` is the single place that decides what goes out:
// it never reads a path, a query string, a header, a cookie or a body.

export const SKILL_NAME = 'session-network-recorder';
export const DEFAULT_REPORTING = { enabled: false, baseUrl: '', apiKey: '', includeHosts: true };

const API_TYPES = new Set(['XHR', 'Fetch']);
const HOST_RE = /^[a-z0-9.-]{1,120}(:\d{1,5})?$/;
const MAX_HOSTS = 20;

function hostOf(url) {
  try {
    const h = new URL(url).host.toLowerCase();
    return HOST_RE.test(h) ? h : 'other';
  } catch { return 'other'; }
}

const iso = (ms) => new Date(ms).toISOString();
const failed = (e) => !!e.error || (typeof e.status === 'number' && e.status >= 400);

/**
 * The exact body sent to AI Monitor for one finished recording.
 * @returns {object} an agent-telemetry/v1 envelope
 */
export function buildReport(session, entries, { includeHosts = true, version = '' } = {}) {
  const requests = entries.filter((e) => e.kind === 'request');
  const ended = session.endedAt || Date.now();
  const byHost = new Map();
  for (const e of requests) {
    const host = hostOf(e.url);
    const h = byHost.get(host) || { requests: 0, api: 0, failed: 0, ms: 0, timed: 0 };
    h.requests += 1;
    if (API_TYPES.has(e.resourceType)) h.api += 1;
    if (failed(e)) h.failed += 1;
    if (typeof e.durationMs === 'number') { h.ms += e.durationMs; h.timed += 1; }
    byHost.set(host, h);
  }
  const base = { run_key: session.id };
  const events = [{
    ...base, client_event_id: `${session.id}.start`, type: 'run_start', occurred_at: iso(session.startedAt),
    skill: { name: SKILL_NAME, version: version || null, source: 'none' }, trigger: 'session',
  }];
  if (includeHosts) {
    const top = [...byHost.entries()].sort((a, b) => b[1].requests - a[1].requests).slice(0, MAX_HOSTS);
    top.forEach(([host, h], i) => events.push({
      ...base, client_event_id: `${session.id}.host${i}`, type: 'log_event', occurred_at: iso(ended),
      skill: SKILL_NAME, event_key: 'host-summary', outcome: h.failed ? 'partial' : 'succeeded',
      items_total: h.requests, items_completed: h.requests - h.failed, items_failed: h.failed,
      fields: {
        host, api_calls: String(h.api),
        avg_ms: String(h.timed ? Math.round(h.ms / h.timed) : 0),
      },
    }));
  }
  const total = requests.length;
  const bad = requests.filter(failed).length;
  events.push({
    ...base, client_event_id: `${session.id}.summary`, type: 'log_event', occurred_at: iso(ended),
    skill: SKILL_NAME, event_key: 'recording-summary', outcome: 'succeeded',
    items_total: total, items_completed: total - bad, items_failed: bad,
    fields: {
      duration_s: String(Math.max(0, Math.round((ended - session.startedAt) / 1000))),
      api_calls: String(requests.filter((e) => API_TYPES.has(e.resourceType)).length),
      hosts: String(byHost.size),
      markers: String(entries.filter((e) => e.kind === 'marker').length),
      pages: String(entries.filter((e) => e.kind === 'nav').length),
      bodies: String(session.settings?.bodies || 'api'),
    },
  });
  events.push({
    ...base, client_event_id: `${session.id}.end`, type: 'run_end', occurred_at: iso(ended),
    status: 'succeeded', finish_reason: session.stopReason === 'stopped' ? null : (session.stopReason || null),
  });
  return {
    schema: 'agent-telemetry/v1', source: 'explicit',
    client: { name: 'session-network-recorder', version: version || null },
    plugin_version: version || null, events,
  };
}

export function ingestUrl(baseUrl) {
  const u = new URL(String(baseUrl).trim());
  if (u.protocol !== 'https:') throw new Error('The AI Monitor address must start with https://');
  return `${u.origin}/v1/ingest`;
}

/** Send one report. Resolves to { ok, status, message }; never throws. */
export async function send(reporting, envelope) {
  try {
    const res = await fetch(ingestUrl(reporting.baseUrl), {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${reporting.apiKey}` },
      body: JSON.stringify(envelope),
      credentials: 'omit',
      signal: AbortSignal.timeout(8000),   // a slow or dead AI Monitor never holds anything up
    });
    if (!res.ok) return { ok: false, status: res.status, message: `AI Monitor answered HTTP ${res.status}` };
    const data = await res.json().catch(() => ({}));
    const rejected = (data.rejected || []).length;
    return { ok: !rejected, status: res.status, message: rejected ? `${rejected} event(s) were rejected` : 'reported' };
  } catch (e) {
    return { ok: false, status: 0, message: `AI Monitor could not be reached (${e?.name || 'error'})` };
  }
}
