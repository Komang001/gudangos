#!/usr/bin/env node
/**
 * Smoke test pencarian cepat (command palette):
 *   1. kata kosong -> tidak ada hasil, ada petunjuk
 *   2. kata terlalu panjang -> 400 query_too_long
 *   3. SKU, nama barang (huruf kecil), bin, nomor pesanan, nomor penerimaan ditemukan
 *   4. lingkup gudang dihormati (bin gudang lain tidak muncul)
 *   5. izin dihormati: peran tanpa order.read tidak menerima hasil pesanan
 *   6. wildcard '%' diperlakukan sebagai teks, bukan "cocokkan semua"
 *   7. maksimal 5 hasil per jenis
 *
 *   API_BASE=http://127.0.0.1:8080 DATABASE_URL=postgres://... node apps/api/scripts/smoke-search.mjs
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
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  let json = {};
  try {
    json = await res.json();
  } catch {
    json = {};
  }
  return { status: res.status, json };
}

const pool = new pg.Pool({ connectionString: DB });
const admin = (await req('POST', '/api/v1/auth/login', null, {
  email: 'admin@gudangos.local',
  password: 'Admin#12345',
})).json.token;

const sites = (await req('GET', '/api/v1/sites', admin)).json.data ?? [];
const whJkt = sites.find((s) => s.code === 'WH-JKT');
const wh2 = sites.find((s) => s.code === 'WH2');

const cari = (q, siteId = whJkt.id, token = admin) =>
  req('GET', `/api/v1/search?q=${encodeURIComponent(q)}&site_id=${siteId}`, token);

const tipe = (res) => (res.json.groups ?? []).map((g) => g.type);
const kode = (res, type) =>
  ((res.json.groups ?? []).find((g) => g.type === type)?.items ?? []).map((i) => i.code);

// ------------------------------------------------------------- 1. kosong ----
const kosong = await cari('');
check('kata kosong -> tanpa hasil + petunjuk', kosong.status === 200 && (kosong.json.groups ?? []).length === 0 && Boolean(kosong.json.note), kosong.json);

// ------------------------------------------------------------- 2. panjang ---
const panjang = await cari('x'.repeat(61));
check('kata > 60 karakter -> 400 query_too_long', panjang.status === 400 && panjang.json.error?.code === 'query_too_long', panjang.json);

// ------------------------------------------------------ 3. SKU dan nama ------
const barang = await cari('SPR-BRG');
check('cari SKU menemukan barang', kode(barang, 'item').includes('SPR-BRG-002'), kode(barang, 'item'));
const hint = (barang.json.groups ?? []).find((g) => g.type === 'item')?.items?.[0]?.hint ?? '';
check('hasil barang menyebut stok tersedia', /\d/.test(hint) && hint.includes('gudang'), hint);

const nama = await cari('bearing');
check('cari nama (huruf kecil) menemukan barang yang sama', kode(nama, 'item').includes('SPR-BRG-002'), kode(nama, 'item'));

// ---------------------------------------------------------------- 4. bin -----
const bin = await cari('DOCK');
check('cari kode bin menemukan lokasi', kode(bin, 'location').length >= 1, kode(bin, 'location'));
check('hasil lokasi menyebut zona', ((bin.json.groups ?? []).find((g) => g.type === 'location')?.items?.[0]?.label ?? '').includes('Zona'), bin.json.groups?.find((g) => g.type === 'location'));

// ------------------------------------------------------------ 5. pesanan -----
const pesananDb = await pool.query(
  `select order_no from sales_order where site_id = $1 order by created_at desc limit 1`,
  [whJkt.id],
);
const adaPesanan = pesananDb.rows.length > 0;
if (adaPesanan) {
  const no = pesananDb.rows[0].order_no;
  const pes = await cari(no);
  check('cari nomor pesanan persis menempatkannya di hasil pertama', kode(pes, 'order')[0] === no, {
    dicari: no,
    dapat: kode(pes, 'order'),
  });
} else {
  console.log('  catatan: belum ada pesanan di gudang ini (dibuat oleh smoke-outbound)');
}

// --------------------------------------------------------- 6. penerimaan -----
const terimaDb = await pool.query(
  `select receipt_no from receipt where site_id = $1 order by created_at desc limit 1`,
  [whJkt.id],
);
if (terimaDb.rows.length) {
  const no = terimaDb.rows[0].receipt_no;
  const ter = await cari(no.slice(0, 12));
  check('cari nomor penerimaan menemukan dokumen', kode(ter, 'receipt').includes(no), { dicari: no, dapat: kode(ter, 'receipt') });
} else {
  console.log('  catatan: belum ada penerimaan di gudang ini');
}

// ------------------------------------------------- 7. lingkup gudang --------
const binWh2 = await pool.query(
  `select id, code from location where site_id = $1 order by code limit 1`,
  [wh2.id],
);
if (binWh2.rows.length) {
  // dua gudang boleh punya kode bin yang sama (B-01-1-1), jadi yang dibandingkan adalah id
  const binWh2Id = binWh2.rows[0].id;
  const kodeBin = binWh2.rows[0].code;
  const idLokasi = (res) =>
    ((res.json.groups ?? []).find((g) => g.type === 'location')?.items ?? []).map((i) => i.id);
  const diWh2 = await cari(kodeBin, wh2.id);
  const diWhJkt = await cari(kodeBin, whJkt.id);
  check('bin gudang kedua ditemukan saat mencari di gudangnya', idLokasi(diWh2).includes(binWh2Id), idLokasi(diWh2));
  check('bin gudang kedua TIDAK muncul saat mencari di gudang lain', !idLokasi(diWhJkt).includes(binWh2Id), idLokasi(diWhJkt));
}

// ------------------------------------------------------ 8. izin per peran ---
const picker = (await req('POST', '/api/v1/auth/login', null, {
  email: 'picker@gudangos.local',
  password: 'Picker#12345',
})).json.token;
check('akun operator bisa login', Boolean(picker), 'picker');

const sebelum = await cari('SO-', whJkt.id, picker);
check('operator dengan order.read menerima hasil pesanan', tipe(sebelum).includes('order'), tipe(sebelum));

// cabut izin di database; authenticate() membaca ulang izin tiap request
const cabut = await pool.query(
  `delete from role_permission
    where role_id = (select id from role where code = 'PICKER')
      and permission_code = 'order.read'`,
);
const sesudah = await cari('SO-', whJkt.id, picker);
check('tanpa order.read, hasil pesanan tidak dikirim', !tipe(sesudah).includes('order'), tipe(sesudah));
const tetap = await cari('SPR', whJkt.id, picker);
check('pencarian lain tetap bekerja setelah izin dicabut', tipe(tetap).includes('item'), tipe(tetap));

// kembalikan izin seperti semula
await pool.query(
  `insert into role_permission (role_id, permission_code)
   select id, 'order.read' from role where code = 'PICKER'
   on conflict do nothing`,
);
const pulih = await cari('SO-', whJkt.id, picker);
check('izin dikembalikan -> hasil pesanan muncul lagi', tipe(pulih).includes('order'), tipe(pulih));

// --------------------------------------------------- 9. wildcard literal ----
const wildcard = await cari('%');
const totalItem = Number((await pool.query('select count(*)::text as n from item where tenant_id = (select tenant_id from site where id = $1) and is_active', [whJkt.id])).rows[0].n);
const hasilWildcard = (wildcard.json.groups ?? []).reduce((s, g) => s + g.items.length, 0);
check('wildcard % tidak berubah jadi "cocokkan semua"', hasilWildcard < totalItem, { hasil: hasilWildcard, totalBarang: totalItem });

// ------------------------------------------------- 10. maksimal 5 hasil -----
const banyak = await cari('B');
const maks = Math.max(0, ...(banyak.json.groups ?? []).map((g) => g.items.length));
check('maksimal 5 hasil per jenis', maks <= 5, maks);

await pool.end();
console.log(`\n${fail === 0 ? 'LULUS' : 'GAGAL'} — ${pass} lulus, ${fail} gagal`);
process.exit(fail === 0 ? 0 : 1);
