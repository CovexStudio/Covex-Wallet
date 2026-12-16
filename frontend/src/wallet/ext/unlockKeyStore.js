// unlockKeyStore.js - where the stay-signed-in wrapping key lives (audit W-02, 2026-12-16).
//
// The hosted wallet keeps a reload signed in until Log out. It does
// that by wrapping the live secret with an AES-GCM key. That key used to be written into the same
// localStorage record as the ciphertext. Now it is a NON-EXTRACTABLE WebCrypto key held in
// IndexedDB: page script can ask the browser to decrypt with it, but nothing can read its bytes,
// and the localStorage record alone no longer opens the session.
//
// Honest limit: a script running on the wallet origin can still call decrypt through the stored
// key while the session exists. The argon2id vault stays passphrase protected.

const DB_NAME = 'covex-unlock-keys';
const STORE = 'keys';

function request(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('IndexedDB request failed.'));
  });
}

function openDb(idb) {
  return new Promise((resolve, reject) => {
    const open = idb.open(DB_NAME, 1);
    open.onupgradeneeded = () => { open.result.createObjectStore(STORE); };
    open.onsuccess = () => resolve(open.result);
    open.onerror = () => reject(open.error || new Error('IndexedDB open failed.'));
  });
}

/** The browser key store, or null when this context has no IndexedDB (then nothing is persisted). */
export function createIndexedDbKeyStore(idb = globalThis.indexedDB) {
  if (!idb) return null;
  let dbPromise = null;
  const db = () => (dbPromise ||= openDb(idb));
  const run = async (mode, fn) => {
    const d = await db();
    const tx = d.transaction(STORE, mode);
    const done = new Promise((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error || new Error('IndexedDB transaction failed.'));
      tx.onabort = () => reject(tx.error || new Error('IndexedDB transaction aborted.'));
    });
    const out = await fn(tx.objectStore(STORE));
    await done;
    return out;
  };
  return {
    put: (id, key) => run('readwrite', (s) => request(s.put(key, id))),
    get: (id) => run('readonly', (s) => request(s.get(id))),
    remove: (id) => run('readwrite', (s) => request(s.delete(id))),
    clear: () => run('readwrite', (s) => request(s.clear())),
  };
}

/** A key store that holds CryptoKey objects in memory. For tests. */
export function createMemoryKeyStore() {
  const m = new Map();
  return {
    put: async (id, key) => void m.set(id, key),
    get: async (id) => m.get(id),
    remove: async (id) => void m.delete(id),
    clear: async () => void m.clear(),
    _size: () => m.size,
  };
}
