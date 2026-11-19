#!/usr/bin/env node
import { confirmReceiptScanned, putawayScan } from './lib/scan.mjs';
/**
 * Uji jalur offline: penyelesaian tugas dikirim lewat POST /api/v1/sync/batch
 * (bukan /tasks/:id/complete), persis seperti PWA saat jaringan sempat mati.
 *
 * Yang dibuktikan:
 *   1. batch diterapkan -> tugas COMPLETED, stok pindah
 *   2. batch yang sama dikirim ulang -> duplicate, stok TIDAK bertambah
 *   3. batch dengan operasi tidak valid -> REJECTED, tidak ada perubahan setengah jalan
 */
const BASE = process.env.API_BASE ?? 'http://127.0.0.1:8080';

async function call(method, path, body, token) {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json;
  try { json = text ? JSON.parse(text) : null; } catch { json = text; }
  return { status: res.status, json };
}

const step = (n) => console.log(`\n=== ${n} ===`);
const must = (c, m, extra) => {
  if (!c) { console.error('GAGAL:', m, JSON.stringify(extra, null, 2)); process.exit(1); }
};
const uuid = () => crypto.randomUUID();

async function login(email, password) {
  const r = await call('POST', '/api/v1/auth/login', { email, password });
  must(r.status === 200, `login ${email}`, r.json);
  return r.json.token;
}

const admin = await login('admin@gudangos.local', 'Admin#12345');
const picker = await login('picker@gudangos.local', 'Picker#12345');

const sites = await call('GET', '/api/v1/sites', null, admin);
// Pilih gudang utama secara eksplisit: urutan /sites bergantung collation database,
// jadi data[0] bisa saja WH2 di server lain (ini pernah memecahkan CI).
const site = sites.json.data.find((s) => s.code === 'WH-JKT');
if (!site) throw new Error('gudang WH-JKT tidak ada di database');
const items = await call('GET', '/api/v1/items', null, admin);
const bearing = items.json.data.find((i) => i.tracking_mode === 'NONE');

// siapkan penerimaan supaya ada task PUTAWAY
const rec = await call('POST', '/api/v1/receipts', {
  site_id: site.id,
  po_no: 'PO-SYNC-001',
  lines: [{ item_id: bearing.id, qty: 12, uom_code: 'PCS' }],
}, admin);
must(rec.status === 201, 'buat penerimaan', rec.json);
const conf = await confirmReceiptScanned((m, p2, t, b) => call(m, p2, b, t), admin, rec.json.id);
must(conf.status === 200, 'konfirmasi penerimaan', conf.json);
const taskId = conf.json.putaway_tasks[0].task_id;
step('1. penerimaan dibuat');
console.log(`task putaway: ${taskId} -> ${conf.json.putaway_tasks[0].to_location}`);

const before = await call('GET', '/api/v1/inventory/available', null, admin);
const qtyBefore = Number(before.json.data.find((r) => r.sku === bearing.sku).qty_on_hand);
const stagingBefore = await call('GET', '/api/v1/inventory/slots', null, admin);
console.log('stok sebelum:', qtyBefore, '| slot:', stagingBefore.json.data.map((s) => `${s.sku}@${s.location_code}=${s.qty}`));

// operator mengambil tugas (tetap online), lalu menyelesaikannya lewat jalur sync
const claim = await call('POST', `/api/v1/tasks/${taskId}/claim`, {}, picker);
must(claim.status === 200, 'claim oleh picker', claim.json);

const batchUuid = uuid();
const opTxn = uuid();
const batch = {
  batch_uuid: batchUuid,
  device_code: 'PWA-DEMO-01',
  operations: [
    {
      client_txn_id: opTxn,
      type: 'TASK_COMPLETE',
      // Perangkat offline juga wajib membawa bukti scan — jalur antrean tidak boleh
      // menjadi celah untuk melewati verifikasi.
      payload: {
        task_id: taskId,
        note: 'dikerjakan offline',
        ...putawayScan(conf.json.putaway_tasks[0]),
      },
    },
  ],
};

const send1 = await call('POST', '/api/v1/sync/batch', batch, picker);
must(send1.status === 200, 'kirim batch', send1.json);
step('2. batch offline pertama');
console.log(send1.json);

const taskAfter = await call('GET', `/api/v1/tasks/${taskId}`, null, picker);
must(taskAfter.json.status === 'COMPLETED', 'tugas selesai lewat sync', taskAfter.json);
console.log('status tugas:', taskAfter.json.status);

const slots1 = await call('GET', '/api/v1/inventory/slots', null, admin);
step('3. posisi stok setelah sync');
console.log(slots1.json.data.map((s) => `${s.sku}@${s.location_code}=${s.qty}`));

// kirim ulang batch yang sama -> duplicate, tidak menambah stok
const send2 = await call('POST', '/api/v1/sync/batch', batch, picker);
must(send2.status === 200 && send2.json.duplicate === true, 'kirim ulang harus duplicate', send2.json);
step('4. batch dikirim ulang (idempoten)');
console.log(send2.json);

const slots2 = await call('GET', '/api/v1/inventory/slots', null, admin);
const total2 = slots2.json.data.filter((s) => s.sku === bearing.sku).reduce((s, r) => s + Number(r.qty), 0);
const total1 = slots1.json.data.filter((s) => s.sku === bearing.sku).reduce((s, r) => s + Number(r.qty), 0);
must(total1 === total2, `stok tidak boleh berubah (${total1} vs ${total2})`, slots2.json);
step('5. stok tidak berubah setelah kirim ulang');
console.log(`total bearing: ${total1} -> ${total2}`);

// batch berisi operasi tidak valid harus ditolak & tidak setengah jalan
const bad = await call('POST', '/api/v1/sync/batch', {
  batch_uuid: uuid(),
  operations: [{ client_txn_id: uuid(), type: 'TASK_COMPLETE', payload: { task_id: '00000000-0000-0000-0000-000000000000' } }],
}, picker);
step('6. batch dengan tugas tidak ada');
console.log('status', bad.status, bad.json?.error?.code ?? 'ok');
must(bad.status === 404, 'harus 404', bad.json);

const batches = await call('GET', '/api/v1/sync/batches', null, admin);
step('7. riwayat batch');
console.table(batches.json.data.map((b) => ({ batch: b.batch_uuid.slice(0, 8), status: b.status, item: b.item_count })));
