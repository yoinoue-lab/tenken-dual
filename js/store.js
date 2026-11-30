// 端末内の保存（IndexedDB）
//
// properties : 物件（名称、図面のファイル名とハッシュ、ページ数）
// pdfs       : 図面PDFの中身（物件ごとに1つ。クラウドへは送らない）
// items      : 指摘・記号（1件＝1データ）

const DB_NAME = 'tenken-dual';
const DB_VERSION = 1;

let dbPromise = null;

function open() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('properties')) db.createObjectStore('properties', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('pdfs')) db.createObjectStore('pdfs', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('items')) {
        const s = db.createObjectStore('items', { keyPath: 'id' });
        s.createIndex('propertyId', 'propertyId');
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

function tx(storeNames, mode, fn) {
  return open().then(db => new Promise((resolve, reject) => {
    const t = db.transaction(storeNames, mode);
    let result;
    Promise.resolve(fn(t)).then(r => { result = r; });
    t.oncomplete = () => resolve(result);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error);
  }));
}

function reqP(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export function listProperties() {
  return tx(['properties'], 'readonly', t => reqP(t.objectStore('properties').getAll()))
    .then(list => list.sort((a, b) => b.updatedAt - a.updatedAt));
}

export function getProperty(id) {
  return tx(['properties'], 'readonly', t => reqP(t.objectStore('properties').get(id)));
}

export function putProperty(p) {
  return tx(['properties'], 'readwrite', t => reqP(t.objectStore('properties').put(p)));
}

export function getPdf(id) {
  return tx(['pdfs'], 'readonly', t => reqP(t.objectStore('pdfs').get(id)))
    .then(r => (r ? r.bytes : null));
}

export function putPdf(id, bytes) {
  return tx(['pdfs'], 'readwrite', t => reqP(t.objectStore('pdfs').put({ id, bytes })));
}

/** 物件と、その図面・指摘をすべて端末から消す */
export function deleteProperty(id) {
  return tx(['properties', 'pdfs', 'items'], 'readwrite', t => {
    t.objectStore('properties').delete(id);
    t.objectStore('pdfs').delete(id);
    const items = t.objectStore('items');
    const req = items.index('propertyId').getAllKeys(id);
    req.onsuccess = () => { for (const k of req.result) items.delete(k); };
  });
}

export function listItems(propertyId) {
  return tx(['items'], 'readonly', t => reqP(t.objectStore('items').index('propertyId').getAll(propertyId)));
}

export function putItem(item) {
  return tx(['items'], 'readwrite', t => reqP(t.objectStore('items').put(item)));
}
