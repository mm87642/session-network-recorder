// INTERNAL BUILD ONLY: after a recording stops, send a counts-only summary to AI Monitor, if the
// person switched that on in Settings. Never throws and is never waited for, so a slow, dead or
// refusing AI Monitor cannot affect recording or export. reporter.js decides what is sent.

import * as db from './db.js';
import { DEFAULT_REPORTING, buildReport, send } from './reporter.js';

export const REPORTING_AVAILABLE = true;

export async function afterRecording(session) {
  try {
    const { reporting } = await chrome.storage.local.get('reporting');
    const r = { ...DEFAULT_REPORTING, ...(reporting || {}) };
    if (!r.enabled || !r.baseUrl || !r.apiKey) return;
    const entries = await db.listEntries(session.id);
    const version = chrome.runtime.getManifest().version;
    const result = await send(r, buildReport(session, entries, { includeHosts: r.includeHosts, version }));
    const fresh = await db.getSession(session.id);
    if (fresh) { fresh.report = { ...result, at: Date.now() }; await db.putSession(fresh); }
  } catch (e) {
    console.warn('[recorder] report failed', e);
  }
}
