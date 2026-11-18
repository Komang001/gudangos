/** Antrean offline: transaksi disimpan di IndexedDB, dikirim ke /api/v1/sync/batch. */
import { api, ApiError } from './api';

export type QueuedOp = {
  id: string;
  type: 'TASK_COMPLETE' | 'COUNT_RECORD';
  payload: Record<string, unknown>;
  label: string;
  ts: number;
};

const DB_NAME = 'gudangos-offline';
const STORE = 'outbox';

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE, { keyPath: 'id' });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function withStore<T>(mode: IDBTransactionMode, fn: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await openDb();
  return new Promise<T>((resolve, reject) => {
    const tx = db.transaction(STORE, mode);
    const req = fn(tx.objectStore(STORE));
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
    tx.oncomplete = () => db.close();
  });
}

export function newTxnId(): string {
  if (typeof crypto !== 'undefined' && 'randomUUID' in crypto) return crypto.randomUUID();
  return `txn-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

export async function enqueue(op: Omit<QueuedOp, 'ts'>): Promise<void> {
  await withStore('readwrite', (store) => store.put({ ...op, ts: Date.now() } as QueuedOp));
}

export async function listQueue(): Promise<QueuedOp[]> {
  const items = await withStore<QueuedOp[]>('readonly', (store) => store.getAll() as IDBRequest<QueuedOp[]>);
  return items.sort((a, b) => a.ts - b.ts);
}

export async function queueSize(): Promise<number> {
  const items = await listQueue();
  return items.length;
}

export async function removeMany(ids: string[]): Promise<void> {
  const db = await openDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE, 'readwrite');
    const store = tx.objectStore(STORE);
    ids.forEach((id) => store.delete(id));
    tx.oncomplete = () => {
      db.close();
      resolve();
    };
    tx.onerror = () => reject(tx.error);
  });
}

/** Kirim seluruh antrean sebagai satu batch. Batch yang sama tidak akan menggandakan stok. */
export async function flushQueue(): Promise<{ applied: number; remaining: number }> {
  const ops = await listQueue();
  if (ops.length === 0) return { applied: 0, remaining: await queueSize() };

  const batchUuid = newTxnId();
  try {
    await api('/api/v1/sync/batch', {
      method: 'POST',
      body: JSON.stringify({
        batch_uuid: batchUuid,
        operations: ops.map((op) => ({
          client_txn_id: op.id,
          type: op.type,
          payload: op.payload,
        })),
      }),
    });
    await removeMany(ops.map((op) => op.id));
    return { applied: ops.length, remaining: await queueSize() };
  } catch (err) {
    if (err instanceof ApiError) {
      // Ditolak server (mis. tugas sudah selesai): antrean dipertahankan agar bisa ditinjau.
      throw err;
    }
    throw new Error('Belum ada koneksi ke server. Antrean tetap tersimpan.');
  }
}
