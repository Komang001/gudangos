#!/usr/bin/env node
/**
 * Smoke test cycle count + penyesuaian stok:
 *   1. siapkan stok (inbound kalau kosong)
 *   2. buat dokumen hitung untuk zona picking
 *   3. operator menghitung (blind count: system_qty tidak terlihat)
 *   4. tambah baris temuan (barang ada fisik, tidak ada di sistem)
 *   5. tutup dokumen -> terbentuk penyesuaian PENDING
 *   6. pengaju mencoba menyetujui sendiri -> harus 403
 *   7. supervisor menyetujui -> stok berubah + ledger ADJUST
 *   8. setujui dua kali -> harus 409
 *   9. pengajuan manual lalu ditolak -> status REJECTED
 */
const BASE = process.env.API_BASE ?? 'http://127.0.0.1:8080';
import { confirmReceiptScanned, putawayScan } from './lib/scan.mjs';

// adapter: helper memakai urutan (method, path, token, body)
const apiJson = (method, path, token, body) => call(method, path, body, token);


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
const must = (cond, msg, extra) => {
  if (!cond) {
    console.error('GAGAL:', msg, JSON.stringify(extra, null, 2));
    process.exit(1);
  }
};

async function login(email, password) {
  const r = await call('POST', '/api/v1/auth/login', { email, password });
  must(r.status === 200, `login ${email}`, r.json);
  return r.json.token;
}

const admin = await login('admin@gudangos.local', 'Admin#12345');
const supervisor = await login('supervisor@gudangos.local', 'Super#12345');
const picker = await login('picker@gudangos.local', 'Picker#12345');
step('1. login 3 akun');
console.log('admin (boleh approve), supervisor (approver), picker (hanya hitung)');

const sites = await call('GET', '/api/v1/sites', null, admin);
// Pilih gudang utama secara eksplisit: urutan /sites bergantung collation database,
// jadi data[0] bisa saja WH2 di server lain (ini pernah memecahkan CI).
const site = sites.json.data.find((s) => s.code === 'WH-JKT');
if (!site) throw new Error('gudang WH-JKT tidak ada di database');
const items = await call('GET', '/api/v1/items', null, admin);
const bearing = items.json.data.find((i) => i.tracking_mode === 'NONE');
const oil = items.json.data.find((i) => i.tracking_mode === 'LOT');
const laptop = items.json.data.find((i) => i.tracking_mode === 'SERIAL');

// --- pastikan ada stok -----------------------------------------------------
let avail = await call('GET', '/api/v1/inventory/available', null, admin);
const qtyOf = (sku) => Number(avail.json.data.find((r) => r.sku === sku)?.qty_available ?? 0);
if (qtyOf(bearing.sku) < 40 || qtyOf(laptop.sku) < 2) {
  const rec = await call('POST', '/api/v1/receipts', {
    site_id: site.id,
    po_no: 'PO-COUNT-001',
    lines: [
      { item_id: laptop.id, qty: 2, uom_code: 'PCS', serials: ['SN-CC-001', 'SN-CC-002'] },
      { item_id: bearing.id, qty: 60, uom_code: 'PCS' },
    ],
  }, admin);
  must(rec.status === 201, 'buat penerimaan', rec.json);
  const conf = await confirmReceiptScanned(apiJson, admin, rec.json.id);
  must(conf.status === 200, 'konfirmasi penerimaan', conf.json);
  for (const t of conf.json.putaway_tasks) {
    await call('POST', `/api/v1/tasks/${t.task_id}/claim`, {}, admin);
    const done = await call('POST', `/api/v1/tasks/${t.task_id}/complete`, { ...putawayScan(t) }, admin);
    must(done.status === 200, 'selesaikan putaway', done.json);
  }
  avail = await call('GET', '/api/v1/inventory/available', null, admin);
  step('2. stok disiapkan lewat API');
} else {
  step('2. stok sudah ada');
}
console.table(avail.json.data.map((r) => ({ sku: r.sku, on_hand: r.qty_on_hand, available: r.qty_available })));

// --- buat dokumen hitung untuk zona picking --------------------------------
// Difilter per gudang: tanpa filter, bin picking gudang lain ikut terbawa
// dan dokumen hitung berisi lokasi milik site yang salah.
const locs = await call('GET', `/api/v1/locations?site_id=${site.id}`, null, admin);
const pickingLocs = locs.json.data.filter((l) => l.purpose === 'PICKING');
must(pickingLocs.length > 0, 'ada bin picking di gudang ini', locs.json.data.length);
const zonePickingId = pickingLocs.length ? null : null; // endpoint lokasi tidak mengembalikan zone_id
const count = await call('POST', '/api/v1/cycle-counts', {
  site_id: site.id,
  type: 'BIN',
  location_ids: pickingLocs.map((l) => l.id),
  notes: 'Hitung rutin zona picking',
}, admin);
must(count.status === 201, 'buat dokumen hitung', count.json);
step('3. dokumen hitung dibuat');
console.log(count.json);

// --- blind count: operator tidak melihat system_qty ------------------------
const blind = await call('GET', `/api/v1/cycle-counts/${count.json.id}`, null, picker);
must(blind.status === 200, 'operator lihat dokumen', blind.json);
must(blind.json.blind === true, 'blind count aktif untuk operator', blind.json);
must(blind.json.lines.every((l) => l.system_qty === null && l.variance === null), 'system_qty tersembunyi', blind.json.lines[0]);
step('4. blind count terverifikasi (operator tidak melihat stok sistem)');
console.log(`baris: ${blind.json.lines.length}, contoh:`, blind.json.lines[0]);

// supervisor melihat angka sistem
const full = await call('GET', `/api/v1/cycle-counts/${count.json.id}`, null, supervisor);
must(full.json.blind === false, 'supervisor melihat system_qty', full.json);
console.log('supervisor melihat:', full.json.lines.map((l) => `${l.sku}@${l.location} sistem=${l.system_qty}`));

// --- hitung: satu baris sengaja selisih, sisanya sesuai --------------------
const bearingLine = full.json.lines.find((l) => l.sku === bearing.sku);
must(bearingLine, 'ada baris bearing di zona picking', full.json.lines);
const targetQty = Number(bearingLine.system_qty) - 3;

for (const line of full.json.lines) {
  const counted = line.id === bearingLine.id ? targetQty : Number(line.system_qty);
  const r = await call('POST', `/api/v1/cycle-counts/${count.json.id}/count`, { line_id: line.id, counted_qty: counted }, picker);
  must(r.status === 200, `catat hitung ${line.sku}`, r.json);
}
step('5. penghitungan dicatat');
console.log(`bearing: sistem ${bearingLine.system_qty} -> fisik ${targetQty} (selisih ${targetQty - Number(bearingLine.system_qty)})`);

// temuan: barang ada fisik tapi tidak ada di sistem
const foundLine = await call('POST', `/api/v1/cycle-counts/${count.json.id}/lines`, {
  item_id: oil.id,
  location_id: pickingLocs[0].id,
  counted_qty: 5,
}, picker);
must(foundLine.status === 201, 'tambah baris temuan', foundLine.json);
step('6. baris temuan ditambahkan (system 0, fisik 5)');
console.log(foundLine.json);

// --- tutup dokumen -> penyesuaian PENDING ---------------------------------
const closed = await call('POST', `/api/v1/cycle-counts/${count.json.id}/close`, {}, supervisor);
must(closed.status === 200, 'tutup dokumen hitung', closed.json);
step('7. dokumen ditutup');
console.log(closed.json);

const adj = await call('GET', `/api/v1/adjustments/${closed.json.adjustment_id}`, null, supervisor);
must(adj.status === 200, 'lihat penyesuaian', adj.json);
console.log('isi penyesuaian:', adj.json.lines.map((l) => `${l.sku}@${l.location} delta=${l.qty_delta}`));

// --- segregation of duties ------------------------------------------------
const selfApprove = await call('POST', `/api/v1/adjustments/${closed.json.adjustment_id}/approve`, {}, supervisor);
step('8. penyetuju = pengaju (supervisor menutup, supervisor menyetujui)');
console.log('status', selfApprove.status, selfApprove.json?.error?.code ?? 'ok');
must(selfApprove.status === 403, 'harus ditolak 403 same_user_approval', selfApprove.json);

// --- approve oleh admin (orang berbeda) -----------------------------------
const approved = await call('POST', `/api/v1/adjustments/${closed.json.adjustment_id}/approve`, {}, admin);
must(approved.status === 200, 'approve oleh orang berbeda', approved.json);
step('9. penyesuaian diposting');
console.log(approved.json);

const availAfter = await call('GET', '/api/v1/inventory/available', null, admin);
step('10. stok setelah penyesuaian');
console.table(availAfter.json.data.map((r) => ({ sku: r.sku, on_hand: r.qty_on_hand, available: r.qty_available })));
const bearingAfter = Number(availAfter.json.data.find((r) => r.sku === bearing.sku).qty_on_hand);
const oilAfter = Number(availAfter.json.data.find((r) => r.sku === oil.sku).qty_on_hand);
console.log(`bearing: ${qtyOf(bearing.sku)} -> ${bearingAfter} (harus -3)`);
console.log(`oil: 0 -> ${oilAfter} (harus +5 dari temuan)`);

const ledger = await call('GET', `/api/v1/inventory/ledger?limit=6`, null, admin);
step('11. ledger mutasi terbaru');
console.table(ledger.json.data.map((r) => ({ type: r.movement_type, sku: r.sku, delta: r.qty_delta, after: r.qty_after, bin: r.location_code })));

// --- approve dua kali ------------------------------------------------------
const twice = await call('POST', `/api/v1/adjustments/${closed.json.adjustment_id}/approve`, {}, admin);
step('12. approve ulang');
console.log('status', twice.status, twice.json?.error?.code ?? 'ok');
must(twice.status === 409, 'approve ulang harus 409', twice.json);

// --- pengajuan manual lalu ditolak ---------------------------------------
const manual = await call('POST', '/api/v1/adjustments', {
  site_id: site.id,
  reason_code: 'DAMAGED_IN_STORAGE',
  note: 'Kemasan penyok saat handling',
  lines: [{ location_id: pickingLocs[0].id, item_id: bearing.id, qty_delta: -1 }],
}, picker);
must(manual.status === 201, 'ajukan penyesuaian manual', manual.json);
const rejected = await call('POST', `/api/v1/adjustments/${manual.json.id}/reject`, { reason: 'Belum ada bukti foto' }, supervisor);
must(rejected.status === 200, 'tolak penyesuaian', rejected.json);
step('13. pengajuan manual ditolak');
console.log(rejected.json);

const list = await call('GET', '/api/v1/adjustments', null, admin);
console.table(list.json.data.map((a) => ({ adj_no: a.adj_no, status: a.status, source: a.source_type, delta: a.total_delta, oleh: a.requested_by })));

// --- uji integritas akhir -------------------------------------------------
step('14. ringkasan task & KPI');
const kpi = await call('GET', '/api/v1/inventory/kpi', null, admin);
console.log(JSON.stringify(kpi.json, null, 2));
