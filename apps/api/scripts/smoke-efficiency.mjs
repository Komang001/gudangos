#!/usr/bin/env node
/**
 * Smoke test fitur efisiensi:
 *   1. replenishment: saran isi ulang + task otomatis + eksekusi memindahkan stok
 *   2. task interleaving: "tugas berikutnya" memilih yang terdekat dari posisi operator
 *   3. kedaluwarsa: lot dengan expiry dekat terdeteksi
 *   4. slotting ABC: kelas A/B/C dihitung dari riwayat picking
 *   5. KPI: dock-to-stock, produktivitas picking, backlog, akurasi
 */
const BASE = process.env.API_BASE ?? 'http://127.0.0.1:8080';
import { confirmReceiptScanned, putawayScan } from './lib/scan.mjs';

// adapter: helper memakai urutan (method, path, token, body)
const apiJson = (method, path, token, body) => call(method, path, body, token);


async function call(method, path, body, token) {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) },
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
const oil = items.json.data.find((i) => i.tracking_mode === 'LOT');

// ---------- siapkan stok di zona storage, picking dikosongkan oleh logika ----------
const rec = await call('POST', '/api/v1/receipts', {
  site_id: site.id,
  po_no: 'PO-EFF-001',
  lines: [{ item_id: bearing.id, qty: 40, uom_code: 'PCS' }],
}, admin);
must(rec.status === 201, 'buat penerimaan bearing', rec.json);
const conf = await confirmReceiptScanned(apiJson, admin, rec.json.id);
must(conf.status === 200, 'konfirmasi penerimaan', conf.json);

// siapkan daftar bin untuk uji interleaving sebelum tugas diselesaikan
const allLocs = (await call('GET', `/api/v1/locations?site_id=${site.id}`, null, admin)).json.data;
const farBin = allLocs.filter((l) => l.purpose === 'PICKING').sort((a, b) => Number(b.pick_order) - Number(a.pick_order))[0];

// ---------- task interleaving (masih ada tugas putaway terbuka) ----------
step('2. tugas berikutnya (interleaving)');
const next = await call('POST', '/api/v1/tasks/next', { from_location: farBin?.code }, picker);
must(next.status === 200, 'ambil tugas berikutnya', next.json);
must(next.json.task, 'harus ada tugas terbuka untuk dipilih', next.json);
console.log('posisi operator:', farBin?.code, '| dipilih:', JSON.stringify(next.json.task, null, 2));

// putaway sengaja diarahkan ke bin STORAGE (bukan picking),
// supaya replenishment punya sumber dan bin picking benar-benar kosong.
const storageLoc = allLocs.find((l) => l.purpose === 'STORAGE');
for (const t of conf.json.putaway_tasks) {
  await call('POST', `/api/v1/tasks/${t.task_id}/claim`, {}, admin);
  const done = await call('POST', `/api/v1/tasks/${t.task_id}/complete`, { to_location_id: storageLoc.id, ...putawayScan(t, storageLoc.code) }, admin);
  must(done.status === 200, 'selesaikan putaway ke storage', done.json);
}
step('1. stok masuk ke zona storage');
const slotsBefore = await call('GET', '/api/v1/inventory/slots', null, admin);
console.table(slotsBefore.json.data.filter((s) => s.sku === bearing.sku).map((s) => ({ bin: s.location_code, qty: s.qty })));
console.log('bin storage contoh:', storageLoc?.code);

// ---------- 2. replenishment ----------
const sug = await call('GET', `/api/v1/replenishment/suggestions?site_id=${site.id}`, null, admin);
must(sug.status === 200, 'saran replenishment', sug.json);
step('2. saran isi ulang bin picking');
console.log(JSON.stringify(sug.json.data.map((s) => ({
  sku: s.sku, picking: s.pick_qty, min: s.min_qty, max: s.max_qty, butuh: s.needed, bisa_diisi: s.taskable_qty, target: s.target?.code,
})), null, 2));

if (sug.json.data.some((s) => s.taskable_qty > 0)) {
  const run = await call('POST', '/api/v1/replenishment/run', { site_id: site.id }, admin);
  must(run.status === 201, 'jalankan replenishment', run.json);
  step('3. task isi ulang dibuat');
  console.log(run.json);

  for (const t of run.json.tasks) {
    const claim = await call('POST', `/api/v1/tasks/${t.task_id}/claim`, {}, picker);
    must(claim.status === 200, 'claim replenish', claim.json);
    const done = await call('POST', `/api/v1/tasks/${t.task_id}/complete`, { ...putawayScan({ sku: t.sku, to_location: t.to }) }, picker);
    must(done.status === 200, 'selesaikan replenish', done.json);
  }

  const slotsAfter = await call('GET', '/api/v1/inventory/slots', null, admin);
  step('4. stok setelah isi ulang');
  console.table(slotsAfter.json.data.map((s) => ({ sku: s.sku, bin: s.location_code, qty: s.qty })));

  const ledger = await call('GET', '/api/v1/inventory/ledger?limit=25', null, admin);
  const repl = ledger.json.data.filter((l) => l.movement_type === 'REPLENISH');
  must(repl.length > 0, 'ledger mencatat mutasi REPLENISH', ledger.json.data.slice(0, 5));
  console.log(
    'ledger REPLENISH:',
    repl.map((r) => `${r.sku} ${r.qty_delta} @${r.location_code}`).join(' | '),
  );
} else {
  step('3. tidak ada yang perlu diisi ulang (stok picking di atas minimum)');
}

// ---------- 4. kedaluwarsa ----------
const oilRec = await call('POST', '/api/v1/receipts', {
  site_id: site.id,
  po_no: 'PO-EFF-002',
  lines: [{ item_id: oil.id, qty: 10, uom_code: 'LTR', lot_no: 'LOT-EXP-01', expiry_date: new Date(Date.now() + 10 * 864e5).toISOString().slice(0, 10) }],
}, admin);
must(oilRec.status === 201, 'terima oli dengan expiry dekat', oilRec.json);
const oilConf = await confirmReceiptScanned(apiJson, admin, oilRec.json.id);
must(oilConf.status === 200, 'konfirmasi oli', oilConf.json);
for (const t of oilConf.json.putaway_tasks) {
  await call('POST', `/api/v1/tasks/${t.task_id}/claim`, {}, admin);
  await call('POST', `/api/v1/tasks/${t.task_id}/complete`, { ...putawayScan(t) }, admin);
}

const exp = await call('GET', `/api/v1/inventory/expiring?days=30&site_id=${site.id}`, null, admin);
must(exp.status === 200, 'daftar kedaluwarsa', exp.json);
step('6. peringatan kedaluwarsa (30 hari)');
console.table(exp.json.data.map((e) => ({ sku: e.sku, lot: e.lot_no, expiry: e.expiry_date, hari: e.days_left, qty: e.qty, bin: e.bins })));
must(exp.json.data.some((e) => e.lot_no === 'LOT-EXP-01'), 'lot expiry terdeteksi', exp.json);

// ---------- 5. slotting ABC ----------
const slot = await call('POST', '/api/v1/reports/slotting/analyze', { site_id: site.id, window_days: 30, apply: true }, admin);
must(slot.status === 200, 'analisa slotting', slot.json);
step('7. slotting ABC dari riwayat picking');
console.table(slot.json.items.map((i) => ({ sku: i.sku, qty: i.qty, share: i.share, abc: i.abc, pick_order: i.current_pick_order, rekomendasi: i.recommendation ?? '-' })));

// ---------- 6. KPI ----------
const kpi = await call('GET', `/api/v1/reports/efficiency?site_id=${site.id}&days=30`, null, admin);
must(kpi.status === 200, 'KPI efisiensi', kpi.json);
step('8. KPI efisiensi gudang');
console.log(JSON.stringify(kpi.json, null, 2));
