// Service worker: records the network traffic of a tab between Start and Stop.
//
// It attaches Chrome's debugger to the tab (that is what shows the "started debugging this
// browser" bar) and listens to the Network domain, because that is the only extension API that
// gives request bodies, response bodies and the real cookie headers. Everything is written to
// IndexedDB on this computer; nothing is sent anywhere.

import * as db from './db.js';

export const DEFAULT_SETTINGS = { bodies: 'api', maxBodyKB: 1024, followNewTabs: true, reloadOnStart: false };

const TEXT_MIME = /json|xml|text\/|javascript|x-www-form-urlencoded|graphql|html|csv|event-stream/i;
const API_TYPES = new Set(['XHR', 'Fetch', 'Document', 'EventSource', 'Other', 'Ping', 'Preflight']);
const BLOCKED_URL = /^(chrome|chrome-extension|chrome-search|edge|about|devtools|view-source):|^https:\/\/(chromewebstore\.google\.com|chrome\.google\.com\/webstore)/i;
const MAX_WS_FRAMES = 200;
const MAX_WS_FRAME_CHARS = 4096;

let rec = null;                 // the active recording, or null
let addTabError = '';           // why the last "add this tab" failed, for the popup
let counter = 0;                // insertion order, breaks ties between entries with the same time
let queue = Promise.resolve();  // events are handled one at a time, in order
const live = new Map();         // request key -> entry still in flight
const extra = new Map();        // request key -> headers that arrived before their request/response
const hops = new Map();         // request key -> number of redirects so far
const hints = new Map();        // request key -> { type, mime }, kept in sync for the body decision
const ready = restore();

// --- state that survives a service worker restart ---------------------------------------------

async function restore() {
  const { rec: saved } = await chrome.storage.session.get('rec');
  if (!saved) return;
  rec = { ...saved, tabs: new Set(saved.tabIds) };
  counter = saved.count || 0;
  const targets = await chrome.debugger.getTargets();
  const attached = new Set(targets.filter((t) => t.attached && t.tabId != null).map((t) => t.tabId));
  for (const id of [...rec.tabs]) if (!attached.has(id)) rec.tabs.delete(id);
  if (!rec.tabs.size) await finalize('worker_restarted');
  else badge(true);
}

let saveTimer = null;
function saveState(now = false) {
  if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
  const write = () => {
    if (!rec) return chrome.storage.session.remove('rec');
    const { tabs, ...plain } = rec;
    return chrome.storage.session.set({ rec: { ...plain, tabIds: [...tabs] } });
  };
  if (now) return write();
  saveTimer = setTimeout(write, 400);
}

function badge(on) {
  chrome.action.setBadgeBackgroundColor({ color: '#d93025' });
  chrome.action.setBadgeText({ text: on ? 'REC' : '' });
  chrome.action.setTitle({ title: on ? 'Recording… click to stop' : 'Session Network Recorder' });
}

function enqueue(fn) {
  queue = queue.then(async () => { await ready; return fn(); }).catch((e) => console.warn('[recorder]', e));
  return queue;
}

async function settings() {
  const { settings: s } = await chrome.storage.local.get('settings');
  return { ...DEFAULT_SETTINGS, ...(s || {}) };
}

// --- start / stop -----------------------------------------------------------------------------

async function attachTab(tabId) {
  const target = { tabId };
  await chrome.debugger.attach(target, '1.3');
  await chrome.debugger.sendCommand(target, 'Network.enable', { maxPostDataSize: rec.settings.maxBodyKB * 1024 });
  await chrome.debugger.sendCommand(target, 'Page.enable');
  // Cross-site iframes and workers run in their own targets: follow them too.
  await chrome.debugger.sendCommand(target, 'Target.setAutoAttach',
    { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }).catch(() => {});
}

async function start(tabId, chosen) {
  if (rec) throw new Error('A recording is already running.');
  const tab = await chrome.tabs.get(tabId);
  if (tab.url && BLOCKED_URL.test(tab.url)) {
    throw new Error('Chrome does not allow recording this page. Open the site you want to record first.');
  }
  const s = { ...(await settings()), ...(chosen || {}) };
  await chrome.storage.local.set({ settings: s });
  const startedAt = Date.now();
  let host = '';
  try { host = new URL(tab.url).host; } catch { /* no url permission: fine */ }
  const session = {
    id: crypto.randomUUID(),
    name: `${host || 'Recording'} · ${new Date(startedAt).toLocaleString()}`,
    startedAt, endedAt: null, rootUrl: tab.url || '', rootTitle: tab.title || '', count: 0, settings: s,
  };
  rec = { sessionId: session.id, startedAt, rootTabId: tabId, tabs: new Set([tabId]), tabOrder: [tabId], count: 0, markers: 0, settings: s, named: !!host };
  counter = 0;
  try {
    await attachTab(tabId);
  } catch (e) {
    rec = null;
    const msg = String(e?.message || e);
    throw new Error(/already attached/i.test(msg)
      ? 'Another debugger is attached to this tab. Close it (or other recording extensions) and try again.'
      : `Could not attach to this tab: ${msg}`);
  }
  await db.putSession(session);
  await saveState(true);
  badge(true);
  if (s.reloadOnStart) await chrome.debugger.sendCommand({ tabId }, 'Page.reload', {}).catch(() => {});
  return session.id;
}

/** Close the recording: detach, stamp the session, clear the in-memory state. */
async function finalize(reason) {
  if (!rec) return null;
  const r = rec;
  rec = null;
  await Promise.all([...r.tabs].map((tabId) => chrome.debugger.detach({ tabId }).catch(() => {})));
  for (const e of live.values()) {   // still in flight when the recording stopped
    e.unfinished = true;
    await db.putEntry(e).catch(() => {});
  }
  live.clear(); extra.clear(); hops.clear(); hints.clear();
  const session = await db.getSession(r.sessionId);
  if (session) {
    session.endedAt = Date.now();
    session.count = r.count;
    session.tabOrder = r.tabOrder || [];   // the order tabs joined: Tab 1 is the one recording started on
    session.stopReason = reason;
    await db.putSession(session);
  }
  await saveState(true);
  badge(false);
  return r.sessionId;
}

const stop = (reason) => enqueue(() => finalize(reason));

/** Add another tab (one the person chose) to the running recording. */
async function addTab(tabId) {
  addTabError = '';
  try { await addTabNow(tabId); } catch (e) { addTabError = String(e?.message || e); }
}

async function addTabNow(tabId) {
  if (!rec) throw new Error('No recording is running.');
  if (rec.tabs.has(tabId)) return;
  const tab = await chrome.tabs.get(tabId);
  if (tab.url && BLOCKED_URL.test(tab.url)) throw new Error('Chrome does not allow recording this page.');
  rec.tabs.add(tabId);   // before attaching, so its first events are not dropped
  try {
    await attachTab(tabId);
    if (!rec.tabOrder.includes(tabId)) rec.tabOrder.push(tabId);
  } catch (e) {
    rec.tabs.delete(tabId);
    const msg = String(e?.message || e);
    throw new Error(/already attached/i.test(msg)
      ? 'Another debugger is attached to this tab. Close it and try again.'
      : `Could not attach to this tab: ${msg}`);
  }
  const n = ++counter;
  await db.putEntry({
    key: `${rec.sessionId}|nav:${n}`, sessionId: rec.sessionId, id: `nav:${n}`, kind: 'nav',
    n, t: Date.now(), tabId, label: tab.url || 'another tab', tabAdded: true,
  });
  await saveState(true);
}

async function addMarker(label) {
  if (!rec) return;
  rec.markers += 1;
  const n = ++counter;
  await db.putEntry({
    key: `${rec.sessionId}|marker:${n}`, sessionId: rec.sessionId, id: `marker:${n}`, kind: 'marker',
    n, t: Date.now(), label: String(label || `Marker ${rec.markers}`).slice(0, 200),
  });
  saveState();
}

// --- network events ---------------------------------------------------------------------------

const keyOf = (source, requestId) => `${source.tabId}:${source.sessionId || ''}:${requestId}`;

function wantBody(hint, encodedLength) {
  if (!rec || rec.settings.bodies === 'none') return false;
  if (encodedLength > rec.settings.maxBodyKB * 1024 * 4) return false;
  if (rec.settings.bodies === 'all') return true;
  if (!hint) return true;
  return API_TYPES.has(hint.type || 'Other') && (!hint.mime || TEXT_MIME.test(hint.mime));
}

chrome.debugger.onEvent.addListener((source, method, params) => {
  if (!method.startsWith('Network.') && !method.startsWith('Page.') && !method.startsWith('Target.')) return;
  // Decided now, not in the queue: Chrome drops a response body once the page navigates away.
  let body = null;
  if (rec && rec.tabs.has(source.tabId)) {
    const k = keyOf(source, params.requestId);
    if (method === 'Network.requestWillBeSent') hints.set(k, { type: params.type });
    else if (method === 'Network.responseReceived') hints.set(k, { type: params.type, mime: params.response?.mimeType });
    else if (method === 'Network.loadingFinished' && wantBody(hints.get(k), params.encodedDataLength)) {
      body = chrome.debugger.sendCommand(source, 'Network.getResponseBody', { requestId: params.requestId })
        .catch((e) => ({ failed: String(e?.message || e) }));
    }
  }
  enqueue(() => onEvent(source, method, params, body));
});

async function current(k) {
  if (live.has(k)) return live.get(k);
  const hop = hops.get(k) || 0;   // after a service worker restart: read it back
  return rec ? db.getEntry(`${rec.sessionId}|${k}${hop ? `#${hop}` : ''}`) : null;
}

function applyResponse(entry, response) {
  entry.status = response.status;
  entry.statusText = response.statusText || '';
  entry.mimeType = response.mimeType || '';
  entry.protocol = response.protocol || '';
  entry.remoteAddress = response.remoteIPAddress ? `${response.remoteIPAddress}:${response.remotePort}` : '';
  entry.fromCache = !!(response.fromDiskCache || response.fromPrefetchCache || entry.fromCache);
  entry.fromServiceWorker = !!response.fromServiceWorker;
  // Headers from the "extra info" event are the raw ones (with Set-Cookie): they win.
  entry.responseHeaders = { ...(response.headers || {}), ...(entry.responseHeaders || {}) };
}

function finish(entry, mono) {
  if (entry.mono != null && mono != null) {
    entry.durationMs = Math.max(0, Math.round((mono - entry.mono) * 1000));
    entry.finishedAt = entry.t + entry.durationMs;
  } else {
    entry.finishedAt = Date.now();
    entry.durationMs = Math.max(0, Math.round(entry.finishedAt - entry.t));
  }
}

function cut(text, limitChars) {
  if (typeof text !== 'string' || text.length <= limitChars) return [text, false];
  return [text.slice(0, limitChars), true];
}

async function onEvent(source, method, p, bodyPromise) {
  if (!rec || !rec.tabs.has(source.tabId)) return;
  const limit = rec.settings.maxBodyKB * 1024;
  const k = p.requestId ? keyOf(source, p.requestId) : null;

  switch (method) {
    case 'Network.requestWillBeSent': {
      if (p.redirectResponse) {
        const prev = await current(k);
        if (prev) {
          applyResponse(prev, p.redirectResponse);
          prev.redirectedTo = p.request.url;
          finish(prev, p.timestamp);
          await db.putEntry(prev);
        }
        hops.set(k, (hops.get(k) || 0) + 1);
      }
      const hop = hops.get(k) || 0;
      const id = `${k}${hop ? `#${hop}` : ''}`;
      const stackUrl = p.initiator?.stack?.callFrames?.[0]?.url;
      const [postData, postCut] = cut(p.request.postData ?? null, limit);
      const entry = {
        key: `${rec.sessionId}|${id}`, sessionId: rec.sessionId, id, kind: 'request', n: ++counter,
        t: p.wallTime ? p.wallTime * 1000 : Date.now(), mono: p.timestamp,
        tabId: source.tabId, frameId: p.frameId || '', inFrame: !!source.sessionId,
        resourceType: p.type || 'Other', method: p.request.method,
        url: p.request.url + (p.request.urlFragment || ''),
        requestHeaders: { ...(p.request.headers || {}) },
        postData, postDataTruncated: postCut, hasPostData: !!p.request.hasPostData,
        initiator: { type: p.initiator?.type || '', url: p.initiator?.url || stackUrl || '' },
        documentURL: p.documentURL || '', redirectHop: hop,
        status: null, statusText: '', responseHeaders: null, mimeType: '',
      };
      const early = extra.get(k);
      if (early?.req) { Object.assign(entry.requestHeaders, early.req); delete early.req; }
      live.set(k, entry);
      rec.count += 1;
      await db.putEntry(entry);
      saveState();
      if (entry.hasPostData && entry.postData == null) {
        // Large or binary payloads are not inlined in the event: ask for them.
        chrome.debugger.sendCommand(source, 'Network.getRequestPostData', { requestId: p.requestId })
          .then((r) => enqueue(async () => {
            [entry.postData, entry.postDataTruncated] = cut(r?.postData ?? null, limit);
            await db.putEntry(entry);
          })).catch(() => {});
      }
      break;
    }
    case 'Network.requestWillBeSentExtraInfo': {
      const entry = live.get(k);
      if (entry && entry.status == null) {
        Object.assign(entry.requestHeaders, p.headers || {});
        await db.putEntry(entry);
      } else {
        extra.set(k, { ...(extra.get(k) || {}), req: p.headers || {} });
      }
      break;
    }
    case 'Network.responseReceivedExtraInfo': {
      const entry = live.get(k);
      if (entry) {
        entry.responseHeaders = { ...(entry.responseHeaders || {}), ...(p.headers || {}) };
        await db.putEntry(entry);
      } else {
        extra.set(k, { ...(extra.get(k) || {}), res: p.headers || {} });
      }
      break;
    }
    case 'Network.responseReceived': {
      const entry = await current(k);
      if (!entry) break;
      const early = extra.get(k);
      if (early?.res) { entry.responseHeaders = { ...(entry.responseHeaders || {}), ...early.res }; extra.delete(k); }
      applyResponse(entry, p.response);
      if (p.type) entry.resourceType = p.type;
      await db.putEntry(entry);
      break;
    }
    case 'Network.requestServedFromCache': {
      const entry = await current(k);
      if (entry) { entry.fromCache = true; await db.putEntry(entry); }
      break;
    }
    case 'Network.loadingFinished': {
      const entry = await current(k);
      if (!entry) break;
      entry.encodedSize = p.encodedDataLength;
      finish(entry, p.timestamp);
      if (bodyPromise) {
        const r = await bodyPromise;
        if (r?.failed) {
          entry.bodySkipped = 'not available';
        } else if (r) {
          [entry.body, entry.bodyTruncated] = cut(r.body, limit);
          entry.bodyBase64 = !!r.base64Encoded;
          entry.bodySize = r.body.length;
        }
      } else if (rec.settings.bodies !== 'none') {
        entry.bodySkipped = p.encodedDataLength > limit * 4 ? 'too large' : 'not text (images, fonts, scripts and styles are skipped)';
      }
      await db.putEntry(entry);
      live.delete(k); extra.delete(k); hints.delete(k);
      break;
    }
    case 'Network.loadingFailed': {
      const entry = await current(k);
      if (!entry) break;
      entry.error = p.errorText || 'failed';
      entry.canceled = !!p.canceled;
      if (p.blockedReason) entry.blockedReason = p.blockedReason;
      finish(entry, p.timestamp);
      await db.putEntry(entry);
      live.delete(k); extra.delete(k); hints.delete(k);
      break;
    }
    case 'Network.webSocketCreated': {
      const entry = {
        key: `${rec.sessionId}|${k}`, sessionId: rec.sessionId, id: k, kind: 'request', n: ++counter,
        t: Date.now(), mono: null, tabId: source.tabId, resourceType: 'WebSocket', method: 'GET', url: p.url,
        requestHeaders: {}, postData: null, initiator: { type: p.initiator?.type || '', url: p.initiator?.url || '' },
        status: null, statusText: '', responseHeaders: null, mimeType: '', frames: [], frameCount: 0,
      };
      live.set(k, entry);
      rec.count += 1;
      await db.putEntry(entry);
      saveState();
      break;
    }
    case 'Network.webSocketWillSendHandshakeRequest': {
      const entry = live.get(k);
      if (entry) { entry.requestHeaders = { ...(p.request?.headers || {}) }; await db.putEntry(entry); }
      break;
    }
    case 'Network.webSocketHandshakeResponseReceived': {
      const entry = live.get(k);
      if (entry) {
        entry.status = p.response?.status ?? null;
        entry.statusText = p.response?.statusText || '';
        entry.responseHeaders = { ...(p.response?.headers || {}) };
        await db.putEntry(entry);
      }
      break;
    }
    case 'Network.webSocketFrameSent':
    case 'Network.webSocketFrameReceived': {
      const entry = live.get(k);
      if (!entry) break;
      entry.frameCount += 1;
      if (entry.frames.length < MAX_WS_FRAMES) {
        const [data, truncated] = cut(p.response?.payloadData ?? '', MAX_WS_FRAME_CHARS);
        entry.frames.push({ dir: method.endsWith('Sent') ? 'sent' : 'received', t: Date.now(), opcode: p.response?.opcode, data, truncated });
        await db.putEntry(entry);
      } else if (entry.frameCount % 50 === 0) {
        await db.putEntry(entry);
      }
      break;
    }
    case 'Network.webSocketClosed': {
      const entry = live.get(k);
      if (!entry) break;
      finish(entry, null);
      await db.putEntry(entry);
      live.delete(k);
      break;
    }
    case 'Page.frameNavigated': {
      if (source.sessionId || p.frame?.parentId) break;   // top-level page only
      if (!rec.named && source.tabId === rec.rootTabId && /^https?:/.test(p.frame.url)) {
        // The tab's address is not always readable when recording starts: name it from the first page.
        rec.named = true;
        const session = await db.getSession(rec.sessionId);
        if (session && !session.rootUrl) {
          session.rootUrl = p.frame.url;
          session.name = `${new URL(p.frame.url).host} · ${new Date(session.startedAt).toLocaleString()}`;
          await db.putSession(session);
        }
      }
      const n = ++counter;
      await db.putEntry({
        key: `${rec.sessionId}|nav:${n}`, sessionId: rec.sessionId, id: `nav:${n}`, kind: 'nav',
        n, t: Date.now(), tabId: source.tabId, label: p.frame.url + (p.frame.urlFragment || ''),
      });
      break;
    }
    case 'Target.attachedToTarget': {
      const child = { tabId: source.tabId, sessionId: p.sessionId };
      chrome.debugger.sendCommand(child, 'Network.enable', { maxPostDataSize: limit }).catch(() => {});
      chrome.debugger.sendCommand(child, 'Target.setAutoAttach',
        { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }).catch(() => {});
      break;
    }
    default:
  }
}

// --- tabs and the debugger bar ----------------------------------------------------------------

chrome.debugger.onDetach.addListener((source, reason) => {
  if (source.sessionId) return;   // an iframe or worker went away
  enqueue(async () => {
    if (!rec || !rec.tabs.has(source.tabId)) return;
    rec.tabs.delete(source.tabId);
    // "Cancel" on Chrome's debugging bar detaches every tab: that is a stop.
    if (reason === 'canceled_by_user' || !rec.tabs.size) await finalize(reason);
    else saveState();
  });
});

chrome.tabs.onCreated.addListener((tab) => {
  enqueue(async () => {
    if (!rec || !rec.settings.followNewTabs || tab.openerTabId == null || !rec.tabs.has(tab.openerTabId)) return;
    rec.tabs.add(tab.id);   // a window the recorded page opened (login pop-up, report in a new tab)
    try {
      await attachTab(tab.id);
      if (!rec.tabOrder.includes(tab.id)) rec.tabOrder.push(tab.id);
      saveState();
    } catch { rec?.tabs.delete(tab.id); }
  });
});

// --- popup and keyboard shortcuts -------------------------------------------------------------

async function state(tabId) {
  await ready;
  const { lastSessionId } = await chrome.storage.session.get('lastSessionId');
  return {
    recording: !!rec, sessionId: rec?.sessionId || null, startedAt: rec?.startedAt || null,
    count: rec?.count || 0, markers: rec?.markers || 0, tabs: rec?.tabs.size || 0,
    tabInRecording: tabId != null && !!rec?.tabs.has(tabId),
    settings: await settings(), lastSessionId: lastSessionId || null,
  };
}

async function handle(msg) {
  await ready;
  switch (msg?.type) {
    case 'getState': return state(msg.tabId);
    case 'addTab': await enqueue(() => addTab(msg.tabId)); if (!rec?.tabs.has(msg.tabId)) throw new Error(addTabError || 'Could not add this tab.'); return state(msg.tabId);
    case 'start': await start(msg.tabId, msg.settings); return state(msg.tabId);
    case 'stop': {
      const sessionId = await stop('stopped');
      if (sessionId) await chrome.storage.session.set({ lastSessionId: sessionId });
      return { ...(await state()), sessionId };
    }
    case 'marker': await enqueue(() => addMarker(msg.label)); return state();
    case 'saveSettings': await chrome.storage.local.set({ settings: { ...(await settings()), ...msg.settings } }); return state();
    default: throw new Error('unknown message');
  }
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  handle(msg).then((result) => sendResponse({ ok: true, result }),
    (e) => sendResponse({ ok: false, error: String(e?.message || e) }));
  return true;
});

chrome.commands.onCommand.addListener(async (command) => {
  await ready;
  if (command === 'add-marker') return enqueue(() => addMarker());
  if (command !== 'toggle-recording') return undefined;
  if (rec) {
    const sessionId = await stop('stopped');
    if (sessionId) {
      await chrome.storage.session.set({ lastSessionId: sessionId });
      chrome.tabs.create({ url: chrome.runtime.getURL(`viewer/viewer.html?session=${sessionId}`) });
    }
    return undefined;
  }
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (tab) await start(tab.id).catch((e) => console.warn('[recorder]', e));
  return undefined;
});
