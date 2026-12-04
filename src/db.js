// IndexedDB storage, shared by the service worker and the viewer page.
// Everything stays on this computer: there is no network code in this extension.

const DB_NAME = 'session-network-recorder';
const DB_VERSION = 1;
let dbPromise = null;

function open() {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains('sessions')) db.createObjectStore('sessions', { keyPath: 'id' });
        if (!db.objectStoreNames.contains('entries')) {
          const s = db.createObjectStore('entries', { keyPath: 'key' });
          s.createIndex('sessionId', 'sessionId');
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => { dbPromise = null; reject(req.error); };
    });
  }
  return dbPromise;
}

function done(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error('transaction aborted'));
  });
}

function ask(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

export async function putSession(session) {
  const tx = (await open()).transaction('sessions', 'readwrite');
  tx.objectStore('sessions').put(session);
  return done(tx);
}

export async function getSession(id) {
  return ask((await open()).transaction('sessions').objectStore('sessions').get(id));
}

export async function listSessions() {
  const all = await ask((await open()).transaction('sessions').objectStore('sessions').getAll());
  return all.sort((a, b) => b.startedAt - a.startedAt);
}

export async function putEntry(entry) {
  const tx = (await open()).transaction('entries', 'readwrite');
  tx.objectStore('entries').put(entry);
  return done(tx);
}

export async function getEntry(key) {
  return ask((await open()).transaction('entries').objectStore('entries').get(key));
}

/** Every entry of a session, in the order things happened. */
export async function listEntries(sessionId) {
  const idx = (await open()).transaction('entries').objectStore('entries').index('sessionId');
  const all = await ask(idx.getAll(IDBKeyRange.only(sessionId)));
  return all.sort((a, b) => (a.t - b.t) || (a.n - b.n));
}

export async function countEntries(sessionId) {
  const idx = (await open()).transaction('entries').objectStore('entries').index('sessionId');
  return ask(idx.count(IDBKeyRange.only(sessionId)));
}

export async function deleteSession(id) {
  const tx = (await open()).transaction(['sessions', 'entries'], 'readwrite');
  tx.objectStore('sessions').delete(id);
  const idx = tx.objectStore('entries').index('sessionId');
  const cursorReq = idx.openKeyCursor(IDBKeyRange.only(id));
  cursorReq.onsuccess = () => {
    const c = cursorReq.result;
    if (c) { tx.objectStore('entries').delete(c.primaryKey); c.continue(); }
  };
  return done(tx);
}
