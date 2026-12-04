#!/usr/bin/env node
/**
 * Smoke test strategi pengambilan stok (FEFO / FIFO / LIFO).
 *
 * Yang dibuktikan — dan ini bagian yang mudah dibohongi kalau hanya diperiksa dari kode:
 *   1. `allocation_policy` benar-benar dibaca mesin alokasi. Sebelumnya urutan FEFO ditulis
 *      langsung di query, sehingga mengubah tabel tidak berpengaruh apa pun.
 *   2. `compare` menampilkan urutan FEFO, FIFO, LIFO yang BERBEDA untuk slot yang sama.
 *   3. Setelah policy diubah ke FIFO, picking benar-benar memilih bin yang paling lama terisi;
 *      setelah diubah ke LIFO, yang paling baru terisi.
 *   4. Default tetap FEFO, hanya satu policy aktif per gudang, dan operator biasa tidak boleh
 *      mengubah strategi (403).
 *
 *   API_BASE=http://127.0.0.1:8080 DATABASE_URL=postgres://... node apps/api/scripts/smoke-allocation.mjs
 */
import pg from 'pg';

const BASE = process.env.API_BASE ?? 'http://127.0.0.1:8080';
const DB = process.env.DATABASE_URL ?? 'postgres://postgres@127.0.0.1:55432/gudangos';
const SITE_KODE = process.env.SITE ?? 'WH-JKT';

let pass = 0;
let fail = 0;
const check = (label, ok, extra = '') => {
  if (ok) {
    pass += 1;
    console.log(`  ok   ${label}`);
  } else {
    fail += 1;
    console.log(`  FAIL ${label} ${typeof extra === 'string' ? extra : JSON.stringify(extra)}`);
  }
};

async function call(method, path, body, token) {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: {
      ...(body ? { 'content-type': 'application/json' } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = text;
  }
  return { status: res.status, json };
}

async function login(email, password) {
  const r = await call('POST', '/api/v1/auth/login', { email, password });
  if (!r.json?.token) throw new Error(`login ${email} gagal: ${r.status} ${JSON.stringify(r.json)}`);
  return r.json.token;
}

const pool = new pg.Pool({ connectionString: DB, max: 2 });

const admin = await login('admin@gudangos.local', 'Admin#12345');
const supervisor = await login('supervisor@gudangos.local', 'Super#12345');
const picker = await login('picker@gudangos.local', 'Picker#12345');

const site = (await pool.query(`select id::text, code from site where code = $1`, [SITE_KODE])).rows[0];
if (!site) throw new Error(`gudang ${SITE_KODE} tidak ada`);

// --- Siapkan barang uji dengan DUA slot berisi stok ------------------------------------------
// Dibuat sendiri lewat API (barang + penyesuaian yang disetujui), bukan mengandalkan data demo:
// tes ini harus jalan di database kosong, tepat setelah migrasi.
const sku = `ALC-${Date.now().toString().slice(-6)}`;
const barang = await call(
  'POST',
  '/api/v1/items',
  { sku, name: 'Barang uji strategi alokasi', tracking_mode: 'NONE', base_uom: 'PCS', standard_cost: 1000 },
  admin,
);
check('buat barang uji', barang.status === 201, barang.json);
const itemId = barang.json.id;

const bins = (
  await pool.query(
    `select loc.id::text, loc.code
       from location loc
       join zone z on z.id = loc.zone_id
      where loc.site_id = $1 and z.code not in ('DOCK', 'TRANSIT')
      order by loc.pick_order nulls last, loc.code
      limit 2`,
    [site.id],
  )
).rows;
check('ada dua bin untuk uji', bins.length === 2, bins.length);

const adj = await call(
  'POST',
  '/api/v1/adjustments',
  {
    site_id: site.id,
    reason_code: 'OPENING',
    note: 'smoke-allocation: stok uji strategi',
    lines: bins.map((b) => ({ location_id: b.id, item_id: itemId, quality: 'GOOD', qty_delta: 30 })),
  },
  admin,
);
check('buat penyesuaian stok awal', adj.status === 201 || adj.status === 200, adj.json);
const setuju = await call('POST', `/api/v1/adjustments/${adj.json.id}/approve`, {}, supervisor);
check('supervisor menyetujui penyesuaian', setuju.status === 200 || setuju.status === 201, setuju.json);

const slot = (
  await pool.query(
    `select b.id::text, loc.code
       from inventory_balance b
       join location loc on loc.id = b.location_id
      where b.item_id = $1 and b.site_id = $2 and b.quality = 'GOOD' and b.qty > 0
      order by loc.pick_order nulls last, loc.code
      limit 2`,
    [itemId, site.id],
  )
).rows;
check('dua slot terbentuk setelah persetujuan', slot.length === 2, slot.length);
const [tua, baru] = slot;


// Umur stok dibuat berbeda supaya FIFO dan LIFO tidak mungkin kebetulan sama.
await pool.query(`update inventory_balance set received_at = now() - interval '30 days' where id = $1`, [tua.id]);
await pool.query(`update inventory_balance set received_at = now() - interval '1 day' where id = $1`, [baru.id]);

// --- 1. compare: tiga urutan berbeda ------------------------------------------------------
const cmp = await call('GET', `/api/v1/allocation/compare?site_id=${site.id}&item_id=${itemId}&qty=1`, null, admin);
check('compare mengembalikan 200', cmp.status === 200, cmp.json);
check('compare memuat urutan FEFO, FIFO, dan LIFO', Boolean(cmp.json?.urutan?.FEFO && cmp.json?.urutan?.FIFO && cmp.json?.urutan?.LIFO), Object.keys(cmp.json?.urutan ?? {}));
check('strategi aktif awal FEFO', cmp.json?.strategy === 'FEFO', cmp.json?.strategy);
check('FIFO mengambil bin paling lama terisi', cmp.json?.urutan?.FIFO?.[0]?.bin === tua.code, {
  diharap: tua.code,
  dapat: cmp.json?.urutan?.FIFO?.[0]?.bin,
});
check('LIFO mengambil bin paling baru terisi', cmp.json?.urutan?.LIFO?.[0]?.bin === baru.code, {
  diharap: baru.code,
  dapat: cmp.json?.urutan?.LIFO?.[0]?.bin,
});
check('FIFO dan LIFO benar-benar berbeda', cmp.json?.urutan?.FIFO?.[0]?.bin !== cmp.json?.urutan?.LIFO?.[0]?.bin);
check('hanya 1 unit yang dialokasikan saat qty=1', cmp.json?.urutan?.FIFO?.reduce((n, x) => n + x.akan_diambil, 0) === 1, cmp.json?.qty_diminta);

// --- 2. izin -------------------------------------------------------------------------------
const tolak = await call('PUT', '/api/v1/allocation/policy', { site_id: site.id, strategy: 'LIFO' }, picker);
check('operator tanpa izin tidak boleh mengubah strategi (403)', tolak.status === 403, tolak.status);

const tanpaSite = await call('GET', '/api/v1/allocation/compare?item_id=' + itemId, null, admin);
check('compare tanpa site_id ditolak 400', tanpaSite.status === 400, tanpaSite.status);

// --- 3. FIFO dipakai mesin alokasi ---------------------------------------------------------
const setFifo = await call('PUT', '/api/v1/allocation/policy', { site_id: site.id, strategy: 'FIFO', name: 'Uji FIFO' }, admin);
check('ubah strategi ke FIFO', setFifo.status === 200 && setFifo.json?.strategy === 'FIFO', setFifo.json);

const polFifo = await call('GET', `/api/v1/allocation/policy?site_id=${site.id}`, null, admin);
check('policy aktif tinggal satu', polFifo.json?.policies?.filter((p) => p.is_active).length === 1, polFifo.json?.policies);

const orderFifo = await call(
  'POST',
  '/api/v1/orders',
  { site_id: site.id, channel: 'B2B', priority: 10, lines: [{ item_id: itemId, qty: 1, uom_code: 'PCS' }] },
  admin,
);
check('buat order untuk uji FIFO', orderFifo.status === 201, orderFifo.json);
const allocFifo = await call('POST', `/api/v1/orders/${orderFifo.json.id}/allocate`, {}, admin);
check('alokasi FIFO berhasil', allocFifo.status === 200, allocFifo.json);
check('alokasi melaporkan strategi FIFO', allocFifo.json?.strategy === 'FIFO', allocFifo.json?.strategy);
check(
  'picking FIFO memilih bin paling lama terisi',
  allocFifo.json?.lines?.[0]?.picks?.[0]?.location === tua.code,
  { diharap: tua.code, dapat: allocFifo.json?.lines?.[0]?.picks?.[0]?.location },
);

// --- 4. LIFO dipakai mesin alokasi ---------------------------------------------------------
const setLifo = await call('PUT', '/api/v1/allocation/policy', { site_id: site.id, strategy: 'LIFO', name: 'Uji LIFO' }, admin);
check('ubah strategi ke LIFO', setLifo.status === 200 && setLifo.json?.strategy === 'LIFO', setLifo.json);

const orderLifo = await call(
  'POST',
  '/api/v1/orders',
  { site_id: site.id, channel: 'RETAIL', priority: 20, lines: [{ item_id: itemId, qty: 1, uom_code: 'PCS' }] },
  admin,
);
const allocLifo = await call('POST', `/api/v1/orders/${orderLifo.json.id}/allocate`, {}, admin);
check('alokasi LIFO berhasil', allocLifo.status === 200, allocLifo.json);
check('alokasi melaporkan strategi LIFO', allocLifo.json?.strategy === 'LIFO', allocLifo.json?.strategy);
check(
  'picking LIFO memilih bin paling baru terisi',
  allocLifo.json?.lines?.[0]?.picks?.[0]?.location === baru.code,
  { diharap: baru.code, dapat: allocLifo.json?.lines?.[0]?.picks?.[0]?.location },
);

// --- 5. kembali ke default FEFO ------------------------------------------------------------
const setFefo = await call('PUT', '/api/v1/allocation/policy', { site_id: site.id, strategy: 'FEFO', name: 'FEFO default' }, admin);
check('kembalikan strategi ke FEFO', setFefo.status === 200 && setFefo.json?.strategy === 'FEFO', setFefo.json);

const polAkhir = await call('GET', `/api/v1/allocation/policy?site_id=${site.id}`, null, admin);
check('strategi akhir FEFO', polAkhir.json?.strategy === 'FEFO', polAkhir.json?.strategy);

// --- 6. lot kedaluwarsa: dilewati secara default ------------------------------------------
// FEFO mengurutkan kedaluwarsa terdekat lebih dulu — termasuk lot yang SUDAH lewat. Tanpa
// penyaringan, barang mati justru terkirim lebih dulu. Default harus menolak.
const skuLot = `ALC-LOT-${Date.now().toString().slice(-6)}`;
const barangLot = await call(
  'POST',
  '/api/v1/items',
  { sku: skuLot, name: 'Barang uji kedaluwarsa', tracking_mode: 'LOT', base_uom: 'PCS', standard_cost: 500 },
  admin,
);
check('buat barang ber-lot', barangLot.status === 201, barangLot.json);
const itemLot = barangLot.json.id;

const lotLewat = (
  await pool.query(
    `insert into lot (tenant_id, item_id, lot_no, expiry_date)
     select tenant_id, $1, 'LOT-LEWAT', current_date - 5 from item where id = $1
     returning id::text`,
    [itemLot],
  )
).rows[0].id;
const lotAman = (
  await pool.query(
    `insert into lot (tenant_id, item_id, lot_no, expiry_date)
     select tenant_id, $1, 'LOT-AMAN', current_date + 90 from item where id = $1
     returning id::text`,
    [itemLot],
  )
).rows[0].id;

const adjLot = await call(
  'POST',
  '/api/v1/adjustments',
  {
    site_id: site.id,
    reason_code: 'OPENING',
    note: 'smoke-allocation: lot kedaluwarsa vs aman',
    lines: [
      { location_id: bins[0].id, item_id: itemLot, lot_id: lotLewat, quality: 'GOOD', qty_delta: 10 },
      { location_id: bins[1].id, item_id: itemLot, lot_id: lotAman, quality: 'GOOD', qty_delta: 10 },
    ],
  },
  admin,
);
const setujuLot = await call('POST', `/api/v1/adjustments/${adjLot.json.id}/approve`, {}, supervisor);
check('stok dua lot disetujui', setujuLot.status === 200 || setujuLot.status === 201, setujuLot.json);

// penerimaan barang ber-lot tanpa nomor lot harus ditolak server
const tanpaLot = await call(
  'POST',
  '/api/v1/receipts',
  { site_id: site.id, po_no: `PO-LOT-${Date.now()}`, lines: [{ item_id: itemLot, qty: 5, uom_code: 'PCS' }] },
  admin,
);
check('penerimaan barang ber-lot tanpa nomor lot ditolak', tanpaLot.status === 400, tanpaLot.status);

const cmpLot = await call('GET', `/api/v1/allocation/compare?site_id=${site.id}&item_id=${itemLot}&qty=1`, null, admin);
const barisLewat = (cmpLot.json?.urutan?.FEFO ?? []).find((b) => b.lot === 'LOT-LEWAT');
check('compare menandai lot kedaluwarsa', Boolean(barisLewat?.sisa_hari < 0), barisLewat);
check('lot kedaluwarsa ditandai dilewati', barisLewat?.dilewati === true && barisLewat?.akan_diambil === 0, barisLewat);
check('default allow_expired = false', cmpLot.json?.allow_expired === false, cmpLot.json?.allow_expired);

const orderAman = await call(
  'POST',
  '/api/v1/orders',
  { site_id: site.id, channel: 'B2B', priority: 10, lines: [{ item_id: itemLot, qty: 1, uom_code: 'PCS' }] },
  admin,
);
const allocAman = await call('POST', `/api/v1/orders/${orderAman.json.id}/allocate`, {}, admin);
check(
  'alokasi melewati lot kedaluwarsa',
  allocAman.json?.lines?.[0]?.picks?.[0]?.location === bins[1].code,
  { diharap: bins[1].code, dapat: allocAman.json?.lines?.[0]?.picks },
);

// --- 7. kalau supervisor menyalakan izin, lot kedaluwarsa boleh keluar --------------------
const izin = await call(
  'PUT',
  '/api/v1/allocation/policy',
  { site_id: site.id, strategy: 'FEFO', name: 'FEFO default', allow_expired: true },
  admin,
);
check('allow_expired bisa dinyalakan', izin.status === 200 && izin.json?.allow_expired === true, izin.json);

const orderLewat = await call(
  'POST',
  '/api/v1/orders',
  { site_id: site.id, channel: 'B2B', priority: 10, lines: [{ item_id: itemLot, qty: 1, uom_code: 'PCS' }] },
  admin,
);
const allocLewat = await call('POST', `/api/v1/orders/${orderLewat.json.id}/allocate`, {}, admin);
check(
  'dengan izin, FEFO mengambil lot kedaluwarsa lebih dulu',
  allocLewat.json?.lines?.[0]?.picks?.[0]?.location === bins[0].code,
  { diharap: bins[0].code, dapat: allocLewat.json?.lines?.[0]?.picks },
);

const matikan = await call(
  'PUT',
  '/api/v1/allocation/policy',
  { site_id: site.id, strategy: 'FEFO', name: 'FEFO default', allow_expired: false },
  admin,
);
check('izin kedaluwarsa dikembalikan ke tolak', matikan.json?.allow_expired === false, matikan.json);

// --- 8. audit tercatat ---------------------------------------------------------------------

const audit = await pool.query(
  `select count(*)::int as n from audit_log where action = 'allocation.policy' and created_at > now() - interval '10 minutes'`,
);
check('perubahan strategi tercatat di audit_log', audit.rows[0].n >= 3, audit.rows[0].n);

await pool.end();
console.log(`\n${pass} lulus, ${fail} gagal`);
process.exit(fail === 0 ? 0 : 1);
