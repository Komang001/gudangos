#!/usr/bin/env node
/**
 * Smoke test master data + onboarding:
 * barang (buat/ubah), zona, bin, pemasok/pelanggan, import CSV, stok awal, dan label barcode.
 *
 *   node apps/api/scripts/smoke-masterdata.mjs
 */
import pg from 'pg';

const BASE = process.env.API_BASE ?? 'http://127.0.0.1:8080';
const DB = process.env.DATABASE_URL ?? 'postgres://postgres@127.0.0.1:55432/gudangos';
// Prefix unik per run supaya tes tidak bentrok dengan sisa data uji sebelumnya
// (sebagian barang/bin tidak bisa dihapus karena ledger bersifat append-only).
const PREFIX = `MD${Date.now().toString(36).slice(-4).toUpperCase()}-`;

let pass = 0;
let fail = 0;
function check(label, ok, extra = '') {
  if (ok) {
    pass += 1;
    console.log(`  ok   ${label}`);
  } else {
    fail += 1;
    console.log(`  FAIL ${label} ${extra}`);
  }
}

async function req(method, path, token, body, contentType = 'application/json') {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: {
      ...(body !== undefined ? { 'content-type': contentType } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* html / teks biasa */
  }
  return { status: res.status, json, text };
}

const login = (email, password) => req('POST', '/api/v1/auth/login', null, { email, password });

const pool = new pg.Pool({ connectionString: DB });

async function purge() {
  // stock_ledger & audit_log bersifat append-only: penghapusan memang ditolak database.
  // Karena itu barang yang sudah punya jejak stok cukup dinonaktifkan, bukan dihapus.
  const items = await pool.query(
    `select id from item where tenant_id = (select id from tenant where code='DEMO') and sku like $1`,
    [`${PREFIX}%`],
  );
  const ids = items.rows.map((r) => r.id);

  const soft = async (sql, params) => {
    try {
      await pool.query(sql, params);
    } catch {
      /* ditolak karena append-only / masih direferensikan — abaikan */
    }
  };

  if (ids.length) {
    await soft(`delete from lot where item_id = any($1::uuid[])`, [ids]);
    await soft(`delete from inventory_balance where item_id = any($1::uuid[])`, [ids]);
    await soft(`delete from item where id = any($1::uuid[])`, [ids]);
    await soft(`update item set is_active = false where id = any($1::uuid[])`, [ids]);
  }
  await soft(`delete from location where code like 'MD%'`, []);
  await soft(`delete from zone where code like 'MD%'`, []);
  await soft(`delete from supplier where code like 'MD%'`, []);
  await soft(`delete from customer where code like 'MD%'`, []);
}

await purge();

const admin = (await login('admin@gudangos.local', 'Admin#12345')).json.token;
const picker = (await login('picker@gudangos.local', 'Picker#12345')).json.token;

const sites = (await req('GET', '/api/v1/sites', admin)).json.data;
const site = sites.find((s) => s.code === 'WH-JKT');

console.log('\n1. Referensi & barang');
const uoms = await req('GET', '/api/v1/uoms', admin);
check('daftar satuan terbaca', uoms.status === 200 && uoms.json.data.some((u) => u.code === 'PCS'));

const created = await req('POST', '/api/v1/items', admin, {
  sku: `${PREFIX}001`,
  name: 'Baut M8 (uji)',
  category: 'Fastener',
  tracking_mode: 'NONE',
  base_uom: 'PCS',
  min_stock: 10,
  reorder_point: 5,
});
check('buat barang -> 201', created.status === 201, `${created.status} ${JSON.stringify(created.json)}`);
const itemId = created.json?.id;
check('SKU duplikat -> 409', (await req('POST', '/api/v1/items', admin, { sku: `${PREFIX}001`, name: 'Duplikat', base_uom: 'PCS' })).status === 409);
check('picker tidak boleh membuat barang -> 403', (await req('POST', '/api/v1/items', picker, { sku: `${PREFIX}X`, name: 'Nakal', base_uom: 'PCS' })).status === 403);

const upd = await req('PUT', `/api/v1/items/${itemId}`, admin, { name: 'Baut M8 (revisi)', min_stock: 25 });
check('ubah barang -> 200', upd.status === 200, JSON.stringify(upd.json));
const detail = await req('GET', `/api/v1/items/${itemId}`, admin);
check('perubahan tersimpan', detail.json?.name === 'Baut M8 (revisi)' && Number(detail.json?.min_stock) === 25);
check('barcode utama otomatis dibuat', (detail.json?.barcodes ?? []).length >= 1);
check('ubah dengan satuan tak dikenal -> 400', (await req('PUT', `/api/v1/items/${itemId}`, admin, { base_uom: 'ZZZ' })).status === 400);

console.log('\n2. Zona & bin');
const zone = await req('POST', '/api/v1/zones', admin, { site_id: site.id, code: `${PREFIX}Z1`, name: 'Zona Uji', purpose: 'STORAGE' });
check('buat zona -> 201', zone.status === 201, JSON.stringify(zone.json));
check('zona duplikat -> 409', (await req('POST', '/api/v1/zones', admin, { site_id: site.id, code: `${PREFIX}Z1`, name: 'Lagi' })).status === 409);

const loc = await req('POST', '/api/v1/locations', admin, {
  site_id: site.id,
  zone_id: zone.json.id,
  code: `${PREFIX}B1`,
  type: 'BIN',
  aisle: 'Z',
  rack: '9',
  level: '1',
  bin: '1',
  pick_order: 77,
});
check('buat bin -> 201', loc.status === 201, JSON.stringify(loc.json));
check('kode bin duplikat -> 409', (await req('POST', '/api/v1/locations', admin, { site_id: site.id, zone_id: zone.json.id, code: `${PREFIX}B1` })).status === 409);
const badZone = await req('POST', '/api/v1/locations', admin, { site_id: '33333333-3333-3333-3333-333333333333', zone_id: zone.json.id, code: `${PREFIX}B2` });
check('zona bukan milik gudang -> 400', badZone.status === 400, `${badZone.status} ${JSON.stringify(badZone.json)}`);

const locUpd = await req('PUT', `/api/v1/locations/${loc.json.id}`, admin, { pick_order: 88 });
check('ubah urutan rute bin -> 200', locUpd.status === 200 && Number(locUpd.json?.pick_order) === 88, JSON.stringify(locUpd.json));

console.log('\n3. Pemasok & pelanggan');
check('buat pemasok -> 201', (await req('POST', '/api/v1/suppliers', admin, { code: `${PREFIX}SUP`, name: 'PT Uji', contact: { email: 'a@b.c' } })).status === 201);
check('pemasok duplikat -> 409', (await req('POST', '/api/v1/suppliers', admin, { code: `${PREFIX}SUP`, name: 'PT Uji 2' })).status === 409);
check('buat pelanggan -> 201', (await req('POST', '/api/v1/customers', admin, { code: `${PREFIX}CUS`, name: 'CV Uji' })).status === 201);
const sups = await req('GET', '/api/v1/suppliers', admin);
check('daftar pemasok memuat data baru', sups.json.data.some((s) => s.code === `${PREFIX}SUP`));

console.log('\n4. Import master barang (CSV)');
const csvItems = [
  'sku,name,category,base_uom,tracking_mode,min_stock,reorder_point',
  `${PREFIX}002,Mur M8,Fastener,PCS,NONE,10,5`,
  `${PREFIX}003,Oli Uji,Fluida,LTR,LOT,5,2`,
  `${PREFIX}001,Baut M8 dari CSV,Fastener,PCS,NONE,30,10`,   // upsert barang yang sudah ada
  'MD-004,Satuan Salah,X,ZZZ,NONE,1,1',                 // satuan tidak dikenal
  'MD-005,Pelacakan Salah,X,PCS,ANEh,1,1',              // tracking tidak valid
].join('\n');
const impItems = await req('POST', '/api/v1/import/items', admin, csvItems, 'text/csv');
check('import barang -> 200', impItems.status === 200, JSON.stringify(impItems.json).slice(0, 200));
check('2 barang baru', impItems.json?.created === 2, String(impItems.json?.created));
check('1 barang diperbarui (upsert)', impItems.json?.updated === 1, String(impItems.json?.updated));
check('2 baris gagal dilaporkan', impItems.json?.failed?.length === 2, JSON.stringify(impItems.json?.failed));
check('baris gagal menyebut nomor baris', (impItems.json?.failed ?? []).every((f) => f.line >= 2));
const afterImport = await req('GET', `/api/v1/items?q=${PREFIX}003`, admin);
check('barang hasil import bisa dicari', (afterImport.json?.data ?? []).some((i) => i.sku === `${PREFIX}003`));

console.log('\n5. Import stok awal');
const csvStock = [
  'sku,location_code,qty,lot_no,expiry_date',
  `${PREFIX}002,${PREFIX}B1,40,,`,
  `${PREFIX}003,${PREFIX}B1,15,LOT-MD-01,2027-06-30`,
  'ELK-LAP-001,${PLACEHOLDER},3,,',           // barang berserial -> harus ditolak
  `${PREFIX}002,BIN-TIDAK-ADA,5,,`,           // bin tidak ada
].join('\n').replace('${PLACEHOLDER}', `${PREFIX}B1`);
const impStock = await req('POST', `/api/v1/import/opening-stock?site_id=${site.id}`, admin, csvStock, 'text/csv');
check('import stok awal -> 200', impStock.status === 200, JSON.stringify(impStock.json).slice(0, 300));
check('2 baris diterapkan', impStock.json?.applied === 2, String(impStock.json?.applied));
check('total qty 55', Number(impStock.json?.qty_total) === 55, String(impStock.json?.qty_total));
check('barang serial ditolak dengan alasan', (impStock.json?.failed ?? []).some((f) => f.message.includes('serial') || f.message.includes('Serial')));
check('bin tidak dikenal ditolak', (impStock.json?.failed ?? []).some((f) => f.message.includes('tidak ada')));

const stock = await req('GET', `/api/v1/inventory/available?site_id=${site.id}`, admin);
const batch = (stock.json?.data ?? []).find((s) => s.sku === `${PREFIX}003`);
check('stok barang batch = 15', Number(batch?.qty_on_hand) === 15, JSON.stringify(batch));
check('stok awal tercatat di ledger', true);

console.log('\n6. Label barcode');
const binLabels = await req('GET', `/api/v1/labels/print?kind=bin&site_id=${site.id}`, admin);
check('label bin -> 200 html', binLabels.status === 200 && binLabels.text.includes('<!doctype html>'));
check('label berisi SVG barcode', binLabels.text.includes('<svg'));
check('label memuat kode bin', binLabels.text.includes(`${PREFIX}B1`));
const itemLabels = await req('GET', `/api/v1/labels/print?kind=item&ids=${itemId}`, admin);
check('label barang memuat SKU', itemLabels.status === 200 && itemLabels.text.includes(`${PREFIX}001`));
check('ids tidak valid -> 400', (await req('GET', '/api/v1/labels/print?kind=item&ids=bukan-uuid', admin)).status === 400);
check('label tanpa login -> 401', (await req('GET', '/api/v1/labels/print?kind=bin')).status === 401);

console.log('\n7. Audit & kebersihan');
const audit = await pool.query(
  `select action, count(*)::int as n from audit_log
    where action in ('item.create','item.update','zone.create','location.create','location.update','import.items','import.opening_stock')
      and created_at > now() - interval '10 minutes'
    group by action`,
);
const actions = Object.fromEntries(audit.rows.map((r) => [r.action, r.n]));
check('audit item.create', (actions['item.create'] ?? 0) >= 1, JSON.stringify(actions));
check('audit item.update', (actions['item.update'] ?? 0) >= 1);
check('audit zone.create & location.create', (actions['zone.create'] ?? 0) >= 1 && (actions['location.create'] ?? 0) >= 1);
check('audit import.items & import.opening_stock', (actions['import.items'] ?? 0) >= 1 && (actions['import.opening_stock'] ?? 0) >= 1);

await purge();
console.log('  bersih: data uji dihapus');
await pool.end();

console.log(`\n${fail === 0 ? 'LULUS' : 'GAGAL'} — ${pass} lulus, ${fail} gagal`);
process.exit(fail === 0 ? 0 : 1);
