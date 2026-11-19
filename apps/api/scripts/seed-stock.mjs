#!/usr/bin/env node
/**
 * Siapkan stok untuk uji UI (fixture, bukan tes).
 *
 * Kenapa ada: UI check butuh barang yang benar-benar ada di bin — kalau database
 * masih kosong (seperti di CI), uji transfer/retur tidak punya apa pun untuk dipindah
 * dan hasilnya "gagal" padahal aplikasinya sehat.
 *
 * Idempoten: kalau stok sudah cukup, tidak membuat penerimaan baru.
 *
 *   API_BASE=http://127.0.0.1:8080 node apps/api/scripts/seed-stock.mjs
 */
const BASE = process.env.API_BASE ?? 'http://127.0.0.1:8080';
import { confirmReceiptScanned, putawayScan } from './lib/scan.mjs';

// adapter: helper memakai urutan (method, path, token, body)
const apiJson = (method, path, token, body) => call(method, path, body, token);

const MIN_QTY = Number(process.env.SEED_MIN_QTY ?? 60);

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

function fail(what, res) {
  console.error(`GAGAL: ${what} — ${res.status} ${JSON.stringify(res.json)}`);
  process.exit(1);
}

const login = await call('POST', '/api/v1/auth/login', { email: 'admin@gudangos.local', password: 'Admin#12345' });
if (login.status !== 200) fail('login admin', login);
const token = login.json.token;

const sites = await call('GET', '/api/v1/sites', null, token);
const site = sites.json.data.find((s) => s.code === 'WH-JKT');
if (!site) fail('gudang WH-JKT tidak ada', sites);

const items = await call('GET', '/api/v1/items?limit=200', null, token);
const bulk = items.json.data.find((i) => i.sku === 'SPR-BRG-002') ?? items.json.data.find((i) => i.tracking_mode === 'NONE');
const unit = items.json.data.find((i) => i.sku === 'ELK-LAP-001') ?? items.json.data.find((i) => i.tracking_mode === 'SERIAL');
if (!bulk || !unit) fail('barang contoh tidak ada di database', items);

const avail = await call('GET', `/api/v1/inventory/available?site_id=${site.id}`, null, token);
const bulkQty = Number(avail.json.data.find((r) => r.item_id === bulk.id)?.qty_available ?? 0);
const unitQty = Number(avail.json.data.find((r) => r.item_id === unit.id)?.qty_available ?? 0);

if (bulkQty >= MIN_QTY && unitQty >= 1) {
  console.log(`stok sudah cukup: ${bulk.sku}=${bulkQty} ${unit.sku}=${unitQty} — tidak membuat penerimaan baru`);
  process.exit(0);
}

const batch = Date.now().toString(36).toUpperCase().slice(-5);
const serials = [`SN-SEED-${batch}-1`, `SN-SEED-${batch}-2`];
const receipt = await call(
  'POST',
  '/api/v1/receipts',
  {
    site_id: site.id,
    po_no: `PO-SEED-${batch}`,
    notes: 'stok awal untuk uji UI',
    lines: [
      { item_id: unit.id, qty: serials.length, uom_code: 'PCS', serials },
      { item_id: bulk.id, qty: MIN_QTY, uom_code: 'PCS' },
    ],
  },
  token,
);
if (receipt.status !== 201) fail('buat penerimaan', receipt);

const confirm = await confirmReceiptScanned(apiJson, token, receipt.json.id);
if (confirm.status !== 200) fail('konfirmasi penerimaan', confirm);
console.log(`penerimaan ${receipt.json.receipt_no ?? receipt.json.id} dikonfirmasi`);

const tasks = await call('GET', '/api/v1/tasks?status=OPEN', null, token);
if (tasks.status !== 200) fail('daftar task', tasks);
let done = 0;
for (const t of tasks.json.data) {
  if (t.site_id && t.site_id !== site.id) continue;
  const claim = await call('POST', `/api/v1/tasks/${t.id}/claim`, {}, token);
  const complete = await call('POST', `/api/v1/tasks/${t.id}/complete`, { note: 'seed stok uji', ...putawayScan(t) }, token);
  if (claim.status === 200 && complete.status === 200) done += 1;
  else console.warn(`  task ${t.id} gagal: claim=${claim.status} complete=${complete.status} ${JSON.stringify(complete.json)}`);
}
console.log(`${done}/${tasks.json.data.length} task putaway selesai`);

const after = await call('GET', `/api/v1/inventory/available?site_id=${site.id}`, null, token);
const afterBulk = Number(after.json.data.find((r) => r.item_id === bulk.id)?.qty_available ?? 0);
if (afterBulk < MIN_QTY) fail(`stok ${bulk.sku} belum cukup setelah penerimaan (${afterBulk})`, after);
console.log(`stok siap: ${bulk.sku}=${afterBulk}, ${unit.sku}=${after.json.data.find((r) => r.item_id === unit.id)?.qty_available ?? 0}`);
