#!/usr/bin/env node
/**
 * Smoke test impor master data (periksa → simpan):
 *   1. template barang & zona/bin bisa diunduh dan memuat kolom wajib
 *   2. periksa (dry run) mengklasifikasi: baru / perbarui / galat — dan TIDAK menulis apa pun
 *      (jumlah barang, jumlah audit `import.items` tetap)
 *   3. baris bermasalah spesifik: satuan tidak dikenal, SKU ganda di file, serial tanpa prefix
 *   4. simpan: menulis, dan impor ulang bersifat idempoten (perbarui, bukan duplikat)
 *   5. zona & bin: zona baru tanpa nama ditolak, zona berulang dengan nama sama boleh,
 *      bin ganda di file ditolak, simpan membuat zona + bin, impor ulang → perbarui
 *   6. header kurang → 400 missing_column; body kosong → 400 empty_body
 *   7. izin: peran tanpa item.write ditolak 403
 *
 *   API_BASE=http://127.0.0.1:8090 DATABASE_URL=postgres://... node apps/api/scripts/smoke-import.mjs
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

async function req(method, path, token, body, headers = {}) {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    ...(body ? { body } : {}),
  });
  const teks = await res.text();
  let json = {};
  try {
    json = JSON.parse(teks);
  } catch {
    json = { raw: teks };
  }
  return { status: res.status, json, headers: res.headers, teks };
}

const pool = new pg.Pool({ connectionString: DB });
const login = async (email, password) =>
  (await req('POST', '/api/v1/auth/login', null, JSON.stringify({ email, password }), {
    'content-type': 'application/json',
  })).json.token;

const admin = await login('admin@gudangos.local', 'Admin#12345');
const tag = `SMK${process.pid % 10000}`;
const SKU_BARU = `${tag}-A`;
const SKU_BARU2 = `${tag}-B`;

const hitung = async (sql, params = []) => Number((await pool.query(sql, params)).rows[0].n);
const jumlahItem = () => hitung('select count(*)::text as n from item');
const jumlahAuditImport = () =>
  hitung(`select count(*)::text as n from audit_log where action in ('import.items','import.locations')`);

// ------------------------------------------------------------------ 1. template
const tItem = await req('GET', '/api/v1/import/template?type=items', admin);
check('template barang 200', tItem.status === 200, tItem.status);
check('template barang memuat kolom wajib', ['sku', 'name', 'base_uom', 'tracking_mode'].every((k) => tItem.teks.split('\n')[0].includes(k)), tItem.teks.split('\n')[0]);
check('template barang dikirim sebagai lampiran CSV', (tItem.headers.get('content-disposition') ?? '').includes('.csv'), tItem.headers.get('content-disposition'));

const tLoc = await req('GET', '/api/v1/import/template?type=locations', admin);
check('template zona/bin 200 + kolom wajib', tLoc.status === 200 && ['zone_code', 'bin_code'].every((k) => tLoc.teks.split('\n')[0].includes(k)), tLoc.teks.split('\n')[0]);
const tBad = await req('GET', '/api/v1/import/template?type=ngawur', admin);
check('tipe template tidak dikenal → 400', tBad.status === 400, tBad.status);

// ------------------------------------------------------- 2. periksa barang ---
const csvItem = [
  'sku,name,category,base_uom,tracking_mode,min_stock,reorder_point,serial_prefix',
  `${SKU_BARU},Barang Uji Impor,Elektronik,PCS,NONE,5,12,`,
  `SPR-BRG-002,Bearing 6204 (diperbarui),Spare part,PCS,NONE,10,25,`,
  `${SKU_BARU2},Satuan Salah,Elektronik,ZZZ,NONE,,,`,
  `${SKU_BARU},Duplikat Dalam File,Elektronik,PCS,NONE,,,`,
  `${tag}-C,Barang Serial Tanpa Prefix,Elektronik,UNIT,SERIAL,,,`,
].join('\n');

const sebelumItem = await jumlahItem();
const sebelumAudit = await jumlahAuditImport();

const periksa = await req('POST', `/api/v1/import/items?dry_run=true`, admin, csvItem, { 'content-type': 'text/csv' });
check('periksa barang 200', periksa.status === 200, periksa.json);
check('mode periksa menyatakan tidak menulis', periksa.json.mode === 'periksa' && periksa.json.ditulis === false, periksa.json);
const rows = periksa.json.rows ?? [];
check('5 baris diperiksa', rows.length === 5, rows.length);

const cariBaris = (sku) => rows.filter((r) => r.sku === sku);
check('barang baru dikenali "baru"', cariBaris(SKU_BARU)[0]?.status === 'baru', cariBaris(SKU_BARU)[0]);
check('barang yang sudah ada dikenali "perbarui"', cariBaris('SPR-BRG-002')[0]?.status === 'perbarui', cariBaris('SPR-BRG-002')[0]);
check('satuan tidak dikenal → galat', cariBaris(SKU_BARU2)[0]?.status === 'galat', cariBaris(SKU_BARU2)[0]);
check('SKU ganda dalam file → galat pada kemunculan kedua', rows[3]?.status === 'galat' && /ganda/i.test(rows[3]?.message ?? ''), rows[3]);
check('barang serial tanpa prefix → galat', cariBaris(`${tag}-C`)[0]?.status === 'galat', cariBaris(`${tag}-C`)[0]);
check('ringkasan: 1 baru, 1 perbarui, 3 galat', periksa.json.ringkasan.baru === 1 && periksa.json.ringkasan.perbarui === 1 && periksa.json.ringkasan.galat === 3, periksa.json.ringkasan);

check('periksa TIDAK menambah barang', (await jumlahItem()) === sebelumItem, { sebelum: sebelumItem, sesudah: await jumlahItem() });
check('periksa TIDAK menulis audit import', (await jumlahAuditImport()) === sebelumAudit, { sebelum: sebelumAudit, sesudah: await jumlahAuditImport() });

// ------------------------------------------------------------ 3. simpan -----
const simpan = await req('POST', '/api/v1/import/items', admin, csvItem, { 'content-type': 'text/csv' });
check('simpan barang 200', simpan.status === 200 && simpan.json.mode === 'simpan', simpan.json.ringkasan);
check('simpan menulis 1 barang baru', simpan.json.created === 1, simpan.json);
check('simpan memperbarui 1 barang lama', simpan.json.updated === 1, simpan.json);
check('baris bermasalah tidak ditulis', simpan.json.ringkasan.galat === 3, simpan.json.ringkasan);
check('barang baru ada di database', (await hitung('select count(*)::text as n from item where sku = $1', [SKU_BARU])) === 1);
check('nama barang lama diperbarui', (await pool.query('select name from item where sku = $1', ['SPR-BRG-002'])).rows[0].name.includes('diperbarui'));
check('audit import.items bertambah satu', (await jumlahAuditImport()) === sebelumAudit + 1, { sebelum: sebelumAudit, sesudah: await jumlahAuditImport() });

// idempoten: impor ulang file yang sama
const ulang = await req('POST', '/api/v1/import/items?dry_run=true', admin, csvItem, { 'content-type': 'text/csv' });
check('impor ulang: barang yang tadi baru kini "perbarui"', cariBaris(SKU_BARU).length > 0 && (ulang.json.rows ?? []).filter((r) => r.sku === SKU_BARU)[0]?.status === 'perbarui', (ulang.json.rows ?? []).filter((r) => r.sku === SKU_BARU)[0]);
check('impor ulang tidak menggandakan barang', (await hitung('select count(*)::text as n from item where sku = $1', [SKU_BARU])) === 1);

// --------------------------------------------------- 4. validasi permintaan --
const tanpaHeader = await req('POST', '/api/v1/import/items?dry_run=true', admin, 'name,uom\nA,PCS', { 'content-type': 'text/csv' });
check('kolom wajib hilang → 400 missing_column', tanpaHeader.status === 400 && tanpaHeader.json.error?.code === 'missing_column', tanpaHeader.json);
check('jawaban menyebut kolom wajib & lokasi template', (tanpaHeader.json.error?.details?.kolom_wajib ?? []).length > 0 && String(tanpaHeader.json.error?.details?.template ?? '').includes('template'), tanpaHeader.json.error?.details);
const kosong = await req('POST', '/api/v1/import/items', admin, '', { 'content-type': 'text/csv' });
check('body kosong → 400 empty_body', kosong.status === 400 && kosong.json.error?.code === 'empty_body', kosong.json);

// -------------------------------------------------------- 5. zona & bin -----
const sites = (await req('GET', '/api/v1/sites', admin)).json.data ?? [];
const site = sites.find((s) => s.code === 'WH-JKT');
const zonaBaru = `${tag}Z`;
const csvLokasi = [
  'zone_code,zone_name,zone_purpose,bin_code,type,pick_order,abc_class',
  `${zonaBaru},Zona Uji Impor,STORAGE,${zonaBaru}-01-1,BIN,90,A`,
  `${zonaBaru},Zona Uji Impor,STORAGE,${zonaBaru}-01-2,BIN,91,A`,
  `${zonaBaru},Nama Beda,STORAGE,${zonaBaru}-01-3,BIN,92,A`,
  `${tag}Y,,STORAGE,${tag}Y-01-1,BIN,93,A`,
  `${tag}Q,Zona Duplikat,STORAGE,${tag}Q-01-1,BIN,94,A`,
  `${tag}Q,Zona Duplikat,STORAGE,${tag}Q-01-1,BIN,95,A`,
].join('\n');

const lokasiSebelum = await hitung('select count(*)::text as n from location where site_id = $1', [site.id]);
const periksaLok = await req('POST', `/api/v1/import/locations?site_id=${site.id}&dry_run=true`, admin, csvLokasi, { 'content-type': 'text/csv' });
check('periksa lokasi 200', periksaLok.status === 200, periksaLok.json);
const rl = periksaLok.json.rows ?? [];
check('dua bin pertama dikenali "baru"', rl[0]?.status === 'baru' && rl[1]?.status === 'baru', rl.slice(0, 2));
check('zona sama dengan nama berbeda → galat', rl[2]?.status === 'galat' && /bernama|nama/i.test(rl[2]?.message ?? ''), rl[2]);
check('zona baru tanpa nama → galat', rl[3]?.status === 'galat' && /zone_name/i.test(rl[3]?.message ?? ''), rl[3]);
check('bin ganda dalam file → galat', rl[5]?.status === 'galat' && /ganda/i.test(rl[5]?.message ?? ''), rl[5]);
check('periksa lokasi tidak menulis bin', (await hitung('select count(*)::text as n from location where site_id = $1', [site.id])) === lokasiSebelum, { sebelum: lokasiSebelum });

const simpanLok = await req('POST', `/api/v1/import/locations?site_id=${site.id}`, admin, csvLokasi, { 'content-type': 'text/csv' });
check('simpan lokasi 200', simpanLok.status === 200 && simpanLok.json.mode === 'simpan', simpanLok.json.ringkasan);
check('zona baru dibuat', (simpanLok.json.zones_created ?? 0) >= 1, simpanLok.json.zones_created);
check('bin baru tersimpan', (await hitung('select count(*)::text as n from location where site_id = $1 and code like $2', [site.id, `${zonaBaru}%`])) === 2, await hitung('select count(*)::text as n from location where site_id = $1 and code like $2', [site.id, `${zonaBaru}%`]));
check('bin yang salah tidak tersimpan', (await hitung('select count(*)::text as n from location where site_id = $1 and code like $2', [site.id, `${tag}Y%`])) === 0);

const ulangLok = await req('POST', `/api/v1/import/locations?site_id=${site.id}&dry_run=true`, admin, csvLokasi, { 'content-type': 'text/csv' });
check('impor ulang lokasi: bin yang ada kini "perbarui"', (ulangLok.json.rows ?? [])[0]?.status === 'perbarui', (ulangLok.json.rows ?? [])[0]);

// ---------------------------------------------------------------- 6. izin ---
const picker = await login('picker@gudangos.local', 'Picker#12345');
check('akun operator bisa login', Boolean(picker));
const tolakItem = await req('POST', '/api/v1/import/items?dry_run=true', picker, csvItem, { 'content-type': 'text/csv' });
check('tanpa item.write: impor barang ditolak 403', tolakItem.status === 403, tolakItem.status);
const tolakLok = await req('POST', `/api/v1/import/locations?site_id=${site.id}&dry_run=true`, picker, csvLokasi, { 'content-type': 'text/csv' });
check('tanpa item.write: impor lokasi ditolak 403', tolakLok.status === 403, tolakLok.status);

// ------------------------------------------------------------- bersihkan ----
// barang uji: hapus barcode/uom dulu (FK), lalu barangnya
const itemUji = await pool.query(`select id from item where sku like $1`, [`${tag}-%`]);
for (const r of itemUji.rows) {
  await pool.query('delete from item_barcode where item_id = $1', [r.id]);
  await pool.query('delete from item_uom where item_id = $1', [r.id]);
  await pool.query('delete from item where id = $1', [r.id]);
}
// bin & zona uji
await pool.query(`delete from location where site_id = $1 and code like any(array[$2,$3])`, [site.id, `${tag}Z%`, `${tag}Q%`]);
await pool.query(`delete from zone where site_id = $1 and code like any(array[$2,$3])`, [site.id, `${tag}Z%`, `${tag}Q%`]);
console.log('  (data uji dibersihkan)');

await pool.end();
console.log(`\n${fail === 0 ? 'LULUS' : 'GAGAL'} — ${pass} lulus, ${fail} gagal`);
process.exit(fail === 0 ? 0 : 1);
