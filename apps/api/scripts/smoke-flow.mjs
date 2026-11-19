#!/usr/bin/env node
/**
 * Smoke test alur inbound end-to-end lewat HTTP API (bukan SQL langsung):
 *   login -> lihat site -> buat penerimaan -> konfirmasi -> task putaway -> selesaikan -> cek stok & ledger
 */
const BASE = process.env.API_BASE ?? 'http://127.0.0.1:8080';
import { confirmReceiptScanned, putawayScan } from './lib/scan.mjs';

async function call(method, path, body, token) {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = text;
  }
  return { status: res.status, json };
}

const step = (name) => console.log(`\n=== ${name} ===`);

// adapter: helper memakai urutan (method, path, token, body)
const apiJson = (method, path, token, body) => call(method, path, body, token);

const login = await call('POST', '/api/v1/auth/login', {
  email: 'admin@gudangos.local',
  password: 'Admin#12345',
});
if (login.status !== 200) throw new Error(`login gagal: ${JSON.stringify(login.json)}`);
const token = login.json.token;
step('1. login'); console.log('OK, user:', login.json.user.name);

const sites = await call('GET', '/api/v1/sites', null, token);
// Pilih gudang utama secara eksplisit: urutan /sites bergantung collation database,
// jadi data[0] bisa saja WH2 di server lain (ini pernah memecahkan CI).
const site = sites.json.data.find((s) => s.code === 'WH-JKT');
if (!site) throw new Error('gudang WH-JKT tidak ada di database');
step('2. site'); console.log(site.code, '-', site.name, `(${site.location_count} lokasi)`);

const items = await call('GET', '/api/v1/items', null, token);
const laptop = items.json.data.find((i) => i.tracking_mode === 'SERIAL');
const bearing = items.json.data.find((i) => i.tracking_mode === 'NONE');
step('3. item'); console.log('SERIAL:', laptop.sku, '| NONE:', bearing.sku);

const serials = ['SN-LAP-0001', 'SN-LAP-0002'];
const receipt = await call(
  'POST',
  '/api/v1/receipts',
  {
    site_id: site.id,
    po_no: 'PO-TEST-001',
    lines: [
      { item_id: laptop.id, qty: 2, uom_code: 'PCS', serials },
      { item_id: bearing.id, qty: 50, uom_code: 'PCS' },
    ],
  },
  token,
);
step('4. buat penerimaan'); console.log(receipt.status, receipt.json);
const receiptId = receipt.json.id;

const confirm = await confirmReceiptScanned(apiJson, token, receiptId);
step('5. konfirmasi penerimaan'); console.log(confirm.status, JSON.stringify(confirm.json, null, 2));

const tasks = await call('GET', '/api/v1/tasks?status=OPEN', null, token);
step('6. antrean task'); console.log('jumlah task:', tasks.json.data.length);
for (const t of tasks.json.data) console.log(` - ${t.task_type} ${t.sku} qty=${t.qty} ${t.from_location} -> ${t.to_location}`);

let done = 0;
for (const t of tasks.json.data) {
  const claim = await call('POST', `/api/v1/tasks/${t.id}/claim`, {}, token);
  const complete = await call('POST', `/api/v1/tasks/${t.id}/complete`, { note: 'smoke test', ...putawayScan(t) }, token);
  if (claim.status === 200 && complete.status === 200) done += 1;
  else console.log('  gagal:', t.id, claim.status, complete.status, JSON.stringify(complete.json));
}
step('7. selesaikan task'); console.log(`${done}/${tasks.json.data.length} task selesai`);

const avail = await call('GET', '/api/v1/inventory/available', null, token);
step('8. stok tersedia'); console.table(
  avail.json.data.map((r) => ({ sku: r.sku, mode: r.tracking_mode, on_hand: r.qty_on_hand, available: r.qty_available, bin: r.bin_count })),
);

const slots = await call('GET', `/api/v1/inventory/slots?item_id=${laptop.id}`, null, token);
step('9. lokasi unit serial');
console.table(slots.json.data.map((r) => ({ sku: r.sku, serial: r.serial_no, bin: r.location_code, qty: r.qty })));

const ledger = await call('GET', `/api/v1/inventory/ledger?limit=10`, null, token);
step('10. ledger (audit trail)');
console.table(ledger.json.data.map((r) => ({ type: r.movement_type, sku: r.sku, delta: r.qty_delta, after: r.qty_after, bin: r.location_code })));

const kpi = await call('GET', '/api/v1/inventory/kpi', null, token);
step('11. KPI'); console.log(JSON.stringify(kpi.json, null, 2));

// Idempotensi: kirim task complete dua kali tidak boleh menggandakan stok
const again = await call('POST', `/api/v1/tasks/${tasks.json.data[0].id}/complete`, {}, token);
step('12. kirim ulang task yang sudah selesai'); console.log('status', again.status, again.json?.error?.code ?? 'ok');

const final = await call('GET', '/api/v1/inventory/available', null, token);
const afterAgain = final.json.data.find((r) => r.sku === laptop.sku);
step('13. stok akhir setelah pengiriman ulang'); console.log('on_hand', afterAgain.qty_on_hand, 'available', afterAgain.qty_available);
