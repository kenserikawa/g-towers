// IndexedDB cache for pins — stale-while-revalidate pattern
const DB_NAME = 'g-towers-cache';
const DB_VERSION = 1;
const STORE_NAME = 'pins';
const SYNC_KEY = 'g-towers-last-sync';

let dbInstance = null;

function openDB() {
  if (dbInstance) return Promise.resolve(dbInstance);

  return new Promise(function (resolve, reject) {
    const request = indexedDB.open(DB_NAME, DB_VERSION);

    request.onupgradeneeded = function (e) {
      const db = e.target.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME, { keyPath: 'id' });
      }
    };

    request.onsuccess = function (e) {
      dbInstance = e.target.result;
      resolve(dbInstance);
    };

    request.onerror = function () {
      reject(request.error);
    };
  });
}

export async function getAllCachedPins() {
  try {
    const db = await openDB();
    return new Promise(function (resolve, reject) {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const store = tx.objectStore(STORE_NAME);
      const request = store.getAll();
      request.onsuccess = function () { resolve(request.result || []); };
      request.onerror = function () { reject(request.error); };
    });
  } catch (err) {
    console.warn('[cache] IndexedDB read failed, returning empty:', err);
    return [];
  }
}

export async function putCachedPin(pin) {
  try {
    const db = await openDB();
    return new Promise(function (resolve, reject) {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      store.put(pin);
      tx.oncomplete = function () { resolve(); };
      tx.onerror = function () { reject(tx.error); };
    });
  } catch (err) {
    console.warn('[cache] IndexedDB put failed:', err);
  }
}

export async function putCachedPins(pins) {
  if (!pins.length) return;
  try {
    const db = await openDB();
    return new Promise(function (resolve, reject) {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      pins.forEach(function (pin) { store.put(pin); });
      tx.oncomplete = function () { resolve(); };
      tx.onerror = function () { reject(tx.error); };
    });
  } catch (err) {
    console.warn('[cache] IndexedDB batch put failed:', err);
  }
}

export async function deleteCachedPin(id) {
  try {
    const db = await openDB();
    return new Promise(function (resolve, reject) {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      store.delete(id);
      tx.oncomplete = function () { resolve(); };
      tx.onerror = function () { reject(tx.error); };
    });
  } catch (err) {
    console.warn('[cache] IndexedDB delete failed:', err);
  }
}

export async function clearCachedPins() {
  try {
    const db = await openDB();
    return new Promise(function (resolve, reject) {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      store.clear();
      tx.oncomplete = function () { resolve(); };
      tx.onerror = function () { reject(tx.error); };
    });
  } catch (err) {
    console.warn('[cache] IndexedDB clear failed:', err);
  }
}

export function getLastSync() {
  return localStorage.getItem(SYNC_KEY);
}

export function setLastSync(ts) {
  localStorage.setItem(SYNC_KEY, ts);
}

export function clearLastSync() {
  localStorage.removeItem(SYNC_KEY);
}
