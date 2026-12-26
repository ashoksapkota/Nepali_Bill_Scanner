const DB_NAME = 'nepal_bill_scanner_db';
const DB_VERSION = 1;

const STORE_BILLS = 'bills';
const STORE_QUEUE = 'offline_queue';
const STORE_META = 'meta';
const META_LAST_SCAN_SN = 'last_scan_sn';

let dbPromise = null;
let snAllocationChain = Promise.resolve();

export function formatScanSN(num) {
  return String(Math.max(0, Number(num) || 0)).padStart(4, '0');
}

function reqToPromise(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error('IndexedDB request failed'));
  });
}

function txDone(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error('IndexedDB transaction failed'));
    tx.onabort = () => reject(tx.error || new Error('IndexedDB transaction aborted'));
  });
}

export function openDB() {
  if (dbPromise) {
    return dbPromise;
  }
  dbPromise = new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);

    request.onupgradeneeded = (event) => {
      const db = event.target.result;

      if (!db.objectStoreNames.contains(STORE_BILLS)) {
        const billsStore = db.createObjectStore(STORE_BILLS, {
          keyPath: 'id',
          autoIncrement: true,
        });
        billsStore.createIndex('by_scan_sn', 'scan_sn', { unique: true });
        billsStore.createIndex('by_mode', 'mode', { unique: false });
        billsStore.createIndex('by_status', 'status', { unique: false });
        billsStore.createIndex('by_invoice_pan', 'invoice_pan_key', { unique: false });
      }

      if (!db.objectStoreNames.contains(STORE_QUEUE)) {
        db.createObjectStore(STORE_QUEUE, {
          keyPath: 'id',
          autoIncrement: true,
        });
      }

      if (!db.objectStoreNames.contains(STORE_META)) {
        db.createObjectStore(STORE_META, { keyPath: 'key' });
      }
    };

    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => {
        db.close();
        dbPromise = null;
      };
      resolve(db);
    };

    request.onerror = () => {
      dbPromise = null;
      reject(request.error || new Error('Failed to open IndexedDB'));
    };
  });
  return dbPromise;
}

/**
 * Serialized atomic Scan_SN allocator (0001, 0002, ...).
 * Guaranteed strictly monotonic even under rapid taps.
 */
export function allocateNextScanSN() {
  const run = async () => {
    const db = await openDB();
    const tx = db.transaction([STORE_META], 'readwrite');
    const store = tx.objectStore(STORE_META);
    const existing = await reqToPromise(store.get(META_LAST_SCAN_SN));
    const nextNum = (existing && Number.isFinite(Number(existing.value))
      ? Number(existing.value)
      : 0) + 1;
    await reqToPromise(store.put({ key: META_LAST_SCAN_SN, value: nextNum }));
    await txDone(tx);
    return {
      scan_sn: formatScanSN(nextNum),
      scan_sn_num: nextNum,
    };
  };

  const result = snAllocationChain.then(run, run);
  snAllocationChain = result.then(
    () => undefined,
    () => undefined
  );
  return result;
}

export async function getCurrentScanSN() {
  const db = await openDB();
  const tx = db.transaction([STORE_META], 'readonly');
  const existing = await reqToPromise(tx.objectStore(STORE_META).get(META_LAST_SCAN_SN));
  await txDone(tx);
  const num = existing && Number.isFinite(Number(existing.value)) ? Number(existing.value) : 0;
  return { scan_sn: formatScanSN(num), scan_sn_num: num };
}

export async function addBill(record) {
  const db = await openDB();
  const tx = db.transaction([STORE_BILLS], 'readwrite');
  const id = await reqToPromise(tx.objectStore(STORE_BILLS).add(record));
  await txDone(tx);
  return { ...record, id };
}

export async function updateBill(record) {
  const db = await openDB();
  const tx = db.transaction([STORE_BILLS], 'readwrite');
  await reqToPromise(tx.objectStore(STORE_BILLS).put(record));
  await txDone(tx);
  return record;
}

export async function deleteBill(id) {
  const db = await openDB();
  const tx = db.transaction([STORE_BILLS], 'readwrite');
  await reqToPromise(tx.objectStore(STORE_BILLS).delete(id));
  await txDone(tx);
}

export async function getBillById(id) {
  const db = await openDB();
  const tx = db.transaction([STORE_BILLS], 'readonly');
  const bill = await reqToPromise(tx.objectStore(STORE_BILLS).get(id));
  await txDone(tx);
  return bill || null;
}

export async function getAllBills() {
  const db = await openDB();
  const tx = db.transaction([STORE_BILLS], 'readonly');
  const bills = await reqToPromise(tx.objectStore(STORE_BILLS).getAll());
  await txDone(tx);
  bills.sort((a, b) => (a.scan_sn_num || 0) - (b.scan_sn_num || 0));
  return bills;
}

export async function findDuplicateByInvoicePan(invoicePanKey, excludeId = null) {
  if (!invoicePanKey) {
    return null;
  }
  const db = await openDB();
  const tx = db.transaction([STORE_BILLS], 'readonly');
  const index = tx.objectStore(STORE_BILLS).index('by_invoice_pan');
  const matches = await reqToPromise(index.getAll(invoicePanKey));
  await txDone(tx);
  const filtered = matches
    .filter((row) => excludeId == null || row.id !== excludeId)
    .sort((a, b) => (a.scan_sn_num || 0) - (b.scan_sn_num || 0));
  return filtered[0] || null;
}

export async function enqueueOfflineScan({
  scan_sn,
  scan_sn_num,
  mode,
  image_base64,
  size_kb,
  last_error = '',
}) {
  const db = await openDB();
  const entry = {
    scan_sn,
    scan_sn_num,
    mode,
    image_base64,
    size_kb: Number(size_kb) || 0,
    attempts: 0,
    created_at: new Date().toISOString(),
    next_retry_at: Date.now(),
    last_error: String(last_error || ''),
  };
  const tx = db.transaction([STORE_QUEUE], 'readwrite');
  const id = await reqToPromise(tx.objectStore(STORE_QUEUE).add(entry));
  await txDone(tx);
  return { ...entry, id };
}

export async function getOfflineQueue() {
  const db = await openDB();
  const tx = db.transaction([STORE_QUEUE], 'readonly');
  const items = await reqToPromise(tx.objectStore(STORE_QUEUE).getAll());
  await txDone(tx);
  items.sort((a, b) => (a.scan_sn_num || 0) - (b.scan_sn_num || 0));
  return items;
}

export async function getOfflineQueueCount() {
  const db = await openDB();
  const tx = db.transaction([STORE_QUEUE], 'readonly');
  const count = await reqToPromise(tx.objectStore(STORE_QUEUE).count());
  await txDone(tx);
  return count;
}

export async function updateQueueItem(item) {
  const db = await openDB();
  const tx = db.transaction([STORE_QUEUE], 'readwrite');
  await reqToPromise(tx.objectStore(STORE_QUEUE).put(item));
  await txDone(tx);
  return item;
}

export async function deleteQueueItem(id) {
  const db = await openDB();
  const tx = db.transaction([STORE_QUEUE], 'readwrite');
  await reqToPromise(tx.objectStore(STORE_QUEUE).delete(id));
  await txDone(tx);
}

/**
 * Zero-Retention atomic commit:
 * Writes the extracted bill row into `bills` AND deletes the source image record
 * from `offline_queue` inside a SINGLE IndexedDB readwrite transaction.
 */
export async function commitBillAndDeleteQueueItem(billRecord, queueItemId) {
  const db = await openDB();
  const tx = db.transaction([STORE_BILLS, STORE_QUEUE], 'readwrite');
  const billId = await reqToPromise(tx.objectStore(STORE_BILLS).add(billRecord));
  if (queueItemId != null) {
    await reqToPromise(tx.objectStore(STORE_QUEUE).delete(queueItemId));
  }
  await txDone(tx);
  return { ...billRecord, id: billId };
}

/**
 * Clears session bills, offline queue images, and resets Scan_SN counter to 0.
 * Preserves Gemini API key & model settings stored in localStorage.
 */
export async function clearSessionData() {
  const db = await openDB();
  const tx = db.transaction([STORE_BILLS, STORE_QUEUE, STORE_META], 'readwrite');
  await reqToPromise(tx.objectStore(STORE_BILLS).clear());
  await reqToPromise(tx.objectStore(STORE_QUEUE).clear());
  await reqToPromise(tx.objectStore(STORE_META).put({ key: META_LAST_SCAN_SN, value: 0 }));
  await txDone(tx);
}
