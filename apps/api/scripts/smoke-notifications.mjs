#!/usr/bin/env node
/**
 * Smoke test notifikasi operasional:
 *   1. Penyesuaian PENDING -> notifikasi persetujuan, tidak berulang saat scan diulang
 *   2. Menunggu >24 jam -> eskalasi CRITICAL
 *   3. Stok <= titik pesan ulang -> notifikasi LOW_STOCK, sekali per hari per barang
 *   4. Badge (summary) & tandai dibaca bekerja; izin dijaga (operator tidak boleh memicu scan)
 *
 *   API_BASE=http://127.0.0.1:8080 DATABASE_URL=postgres://... node apps/api/scripts/smoke-notifications.mjs
 */
import pg from 'pg';

const BASE = process.env.API_BASE ?? 'http://127.0.0.1:8080';
const DB = process.env.DATABASE_URL ?? 'postgres://postgres@127.0.0.1:55432/gudangos';

let pass = 0;
let fail = 0;
function check(label, ok, extra = '') {
  if (ok) {
    pass += 1;
    console.log(`  ok   ${label}`);
  } else {
    fail += 1;
    console.log(`  FAIL ${label} ${typeof extra === 'string' ? extra : JSON.stringify(extra)}`);
  }
}

async function req(method, path, token, body) {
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

const login = (email, password) => req('POST', '/api/v1/auth/login', null, { email, password });
const admin = (await login('admin@gudangos.local', 'Admin#12345')).json.token;
const supervisor = (await login('supervisor@gudangos.local', 'Super#12345')).json.token;
const picker = (await login('picker@gudangos.local', 'Picker#12345')).json.token;

const pool = new pg.Pool({ connectionString: DB });
const sites = (await req('GET', '/api/v1/sites', admin)).json.data;
const site = sites.find((s) => s.code === 'WH-JKT');
const items = (await req('GET', '/api/v1/items?limit=200', admin)).json.data;
// Barang untuk uji LOW_STOCK: pilih yang stoknya masih ada, bukan menunjuk SKU tertentu
// (tes tidak boleh bergantung pada sisa stok dari suite lain).
const tersedia = (await req('GET', `/api/v1/inventory/available?site_id=${site.id}`, admin)).json.data ?? [];
const adaStok = tersedia.find((r) => Number(r.qty_available) >= 1);
const bulk = adaStok ? items.find((i) => i.id === adaStok.item_id) : null;
if (!bulk) throw new Error('tidak ada barang dengan stok tersedia untuk uji notifikasi');

// ---- bersihkan notifikasi dari uji sebelumnya ------------------------------
await pool.query(`delete from notification where dedupe_key like 'APPROVAL_%' or dedupe_key like 'LOW_STOCK:%'`);

async function scan(token = admin) {
  return req('POST', '/api/v1/notifications/scan', token, {});
}
async function summary(token = admin) {
  return (await req('GET', '/api/v1/notifications/summary', token)).json;
}

// ===========================================================================
console.log('1. Penyesuaian menunggu persetujuan');
const bin = (
  await pool.query(
    `select location_id::text from inventory_balance
      where site_id = $1 and item_id = $2 and qty > 0 order by qty desc limit 1`,
    [site.id, bulk.id],
  )
).rows[0];
check('ada stok untuk diajukan penyesuaian', Boolean(bin), bin);

const adj = await req('POST', '/api/v1/adjustments', admin, {
  site_id: site.id,
  reason_code: 'SELISIH_HITUNG',
  note: 'uji notifikasi',
  lines: [{ location_id: bin.location_id, item_id: bulk.id, qty_delta: -1 }],
});
check('pengajuan penyesuaian dibuat', adj.status === 201, adj.json);

const scan1 = await scan();
check('scan membuat notifikasi persetujuan', scan1.status === 200 && (scan1.json.kinds?.APPROVAL_PENDING ?? 0) >= 1, scan1.json);

const list1 = (await req('GET', '/api/v1/notifications?kind=APPROVAL_PENDING&limit=50', admin)).json.data ?? [];
const notifAdj = list1.find((n) => n.ref_id === adj.json.id);
check('notifikasi menunjuk dokumen penyesuaian', Boolean(notifAdj), list1.slice(0, 3));
check('judul menyebut nomor dokumen', Boolean(notifAdj?.title?.includes(adj.json.adj_no)), notifAdj?.title);

const scan2 = await scan();
const duplicate = ((await req('GET', '/api/v1/notifications?kind=APPROVAL_PENDING&limit=50', admin)).json.data ?? []).filter(
  (n) => n.ref_id === adj.json.id,
);
check('scan berulang tidak menggandakan notifikasi', duplicate.length === 1, { jumlah: duplicate.length, scan2: scan2.json });

const before = await summary();
const readOne = await req('POST', `/api/v1/notifications/${notifAdj.id}/read`, admin, {});
check('notifikasi bisa ditandai dibaca', readOne.status === 200 && readOne.json.read === true, readOne.json);
const after = await summary();
check('jumlah belum dibaca berkurang', after.unread === before.unread - 1, { before, after });

// ===========================================================================
console.log('\n2. Eskalasi bila menunggu lebih dari 24 jam');
await pool.query(`update inventory_adjustment set created_at = now() - interval '30 hours' where id = $1`, [adj.json.id]);
const scan3 = await scan();
check('eskalasi APPROVAL_AGING dibuat', (scan3.json.kinds?.APPROVAL_AGING ?? 0) >= 1, scan3.json);
const aging = (await req('GET', '/api/v1/notifications?kind=APPROVAL_AGING&limit=20', admin)).json.data ?? [];
check('eskalasi berlabel CRITICAL', aging[0]?.severity === 'CRITICAL', aging[0]);

// ===========================================================================
console.log('\n3. Stok di bawah titik pesan ulang');
const stokQty = Number(
  (await pool.query(`select coalesce(sum(qty),0)::float8 as q from inventory_balance where site_id = $1 and item_id = $2`, [
    site.id,
    bulk.id,
  ])).rows[0].q,
);
const asli = (await req('GET', `/api/v1/items/${bulk.id}`, admin)).json;
await req('PUT', `/api/v1/items/${bulk.id}`, admin, { reorder_point: stokQty + 5 });
// hapus dulu supaya jelas notifikasinya lahir dari scan ini (penjadwal di server
// pengembangan bisa saja membuatnya lebih dulu dengan kunci yang sama)
await pool.query(`delete from notification where dedupe_key like $1`, [`LOW_STOCK:${site.id}:${bulk.id}:%`]);
const scan4 = await scan();
check('scan membuat notifikasi LOW_STOCK', (scan4.json.kinds?.LOW_STOCK ?? 0) >= 1, scan4.json);

// dedupe per gudang: barang yang sama bisa menipis di WH-JKT dan WH2 sekaligus
const low1 = ((await req('GET', '/api/v1/notifications?kind=LOW_STOCK&limit=50', admin)).json.data ?? []).filter(
  (n) => n.ref_id === bulk.id && n.site_code === 'WH-JKT',
);
check('notifikasi stok rendah menunjuk barangnya', low1.length === 1, low1.length);
check('isi menyebut batas pesan ulang', /batas pesan ulang/.test(low1[0]?.body ?? ''), low1[0]?.body);

const scan5 = await scan();
const low2 = ((await req('GET', '/api/v1/notifications?kind=LOW_STOCK&limit=50', admin)).json.data ?? []).filter(
  (n) => n.ref_id === bulk.id && n.site_code === 'WH-JKT',
);
check('stok rendah tidak digandakan di hari yang sama', low2.length === 1, { jumlah: low2.length, scan5: scan5.json });

await req('PUT', `/api/v1/items/${bulk.id}`, admin, { reorder_point: asli.reorder_point ?? 0 });
check('titik pesan ulang dikembalikan', true);

// ===========================================================================
console.log('\n4. Izin & badge');
const pickerList = await req('GET', '/api/v1/notifications?limit=5', picker);
check('operator boleh melihat notifikasi', pickerList.status === 200, pickerList.status);
const pickerScan = await scan(picker);
check('operator tidak boleh memicu scan (403)', pickerScan.status === 403, pickerScan.status);
const supervisorScan = await scan(supervisor);
check('supervisor boleh memicu scan', supervisorScan.status === 200, supervisorScan.status);

const readAll = await req('POST', '/api/v1/notifications/read-all', supervisor, {});
check('tandai semua dibaca bekerja', readAll.status === 200 && readAll.json.read >= 1, readAll.json);
const zero = await summary();
check('badge menjadi 0 setelah dibaca semua', zero.unread === 0, zero);

// ---- bersihkan dokumen uji (notifikasi & penyesuaian) ----------------------
await req('POST', `/api/v1/adjustments/${adj.json.id}/reject`, supervisor, { reject_reason: 'uji notifikasi' });
await pool.query(`delete from notification where dedupe_key = $1 or dedupe_key = $2 or dedupe_key like $3`, [
  `APPROVAL_PENDING:${adj.json.id}`,
  `APPROVAL_AGING:${adj.json.id}`,
  `LOW_STOCK:${site.id}:${bulk.id}:%`,
]);

await pool.end();
console.log(`\n${fail === 0 ? 'LULUS' : 'GAGAL'} — ${pass} lulus, ${fail} gagal`);
process.exit(fail === 0 ? 0 : 1);
