/**
 * Impor master data dengan **pemeriksaan lebih dulu** (dry run).
 *
 * Masalah yang diselesaikan: impor lama langsung menulis, lalu melaporkan baris yang gagal
 * setelah data setengah masuk. Orang yang mengisi 300 SKU tidak bisa memeriksa hasilnya
 * sebelum menyesal. Di sini alur dibalik: periksa → lihat per baris → baru simpan.
 *
 * Prinsip yang dijaga:
 *  - **dry run tidak menulis apa pun** (tidak ada baris, tidak ada audit)
 *  - **aturan validasi sama** untuk periksa dan simpan (satu fungsi, bukan dua salinan)
 *  - **klasifikasi jujur**: `baru`, `perbarui`, atau `galat` dengan pesan yang bisa ditindaklanjuti
 *  - **idempoten**: SKU/bin yang sudah ada diperbarui, bukan diduplikasi
 */
import type pg from 'pg';
import { q, tx } from '../../db.ts';
import { HttpError } from '../../http.ts';

export type StatusBaris = 'baru' | 'perbarui' | 'galat';
export type BarisPeriksa = {
  line: number;
  kunci: string;
  status: StatusBaris;
  message?: string;
};

export type Ringkasan = { total: number; baru: number; perbarui: number; galat: number };

export function ringkas(rows: BarisPeriksa[]): Ringkasan {
  return {
    total: rows.length,
    baru: rows.filter((r) => r.status === 'baru').length,
    perbarui: rows.filter((r) => r.status === 'perbarui').length,
    galat: rows.filter((r) => r.status === 'galat').length,
  };
}

export function toRecords(csv: string): { header: string[]; records: { line: number; data: Record<string, string> }[] } {
  const rows = parseCsv(csv);
  if (rows.length < 2) throw new HttpError(400, 'CSV harus punya baris header dan minimal satu baris data', 'empty_csv');
  const header = rows[0]!.map((h) => h.toLowerCase().trim().replace(/\s+/g, '_'));
  const records = rows
    .slice(1)
    .map((cells, index) => {
      const data: Record<string, string> = {};
      header.forEach((key, i) => {
        data[key] = (cells[i] ?? '').trim();
      });
      return { line: index + 2, data }; // baris 1 = header
    })
    .filter((r) => Object.values(r.data).some((v) => v !== ''));
  return { header, records };
}

/** CSV kecil, tanpa dependensi: dukung kutip ganda dan koma/titik koma. */
export function parseCsv(text: string): string[][] {
  const clean = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const koma = (clean.match(/,/g) ?? []).length;
  const titikKoma = (clean.match(/;/g) ?? []).length;
  const pemisah = titikKoma > koma ? ';' : ',';

  const rows: string[][] = [];
  let field = '';
  let row: string[] = [];
  let dalamKutip = false;

  for (let i = 0; i < clean.length; i += 1) {
    const ch = clean[i]!;
    if (dalamKutip) {
      if (ch === '"') {
        if (clean[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          dalamKutip = false;
        }
      } else {
        field += ch;
      }
      continue;
    }
    if (ch === '"') {
      dalamKutip = true;
    } else if (ch === pemisah) {
      row.push(field);
      field = '';
    } else if (ch === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows.filter((r) => r.some((c) => c.trim() !== ''));
}

export function num(value: string | undefined): number | null {
  if (value === undefined || value === '') return null;
  const n = Number(value.replace(',', '.'));
  return Number.isFinite(n) ? n : null;
}

// ---------------------------------------------------------------------------
// Barang
// ---------------------------------------------------------------------------
const TRACKING = ['NONE', 'LOT', 'SERIAL', 'LOT_SERIAL'];

export type PeriksaItem = {
  line: number;
  sku: string;
  name: string;
  category: string | null;
  uom: string;
  tracking: string;
  minStok: number | null;
  reorder: number | null;
  prefix: string | null;
  barcode: string | null;
  status: StatusBaris;
  message?: string;
};

export async function periksaItems(
  c: pg.PoolClient,
  tenantId: string,
  records: { line: number; data: Record<string, string> }[],
): Promise<PeriksaItem[]> {
  const uoms = new Set((await c.query<{ code: string }>(`select code from uom`)).rows.map((u) => u.code));
  const ada = new Set(
    (
      await c.query<{ sku: string }>(
        `select upper(sku) as sku from item where tenant_id = $1 and sku = any($2::text[])`,
        [tenantId, records.map((r) => (r.data.sku ?? '').trim()).filter(Boolean)],
      )
    ).rows.map((r) => r.sku),
  );
  const barcodeDipakai = new Map<string, string>();
  if (records.length) {
    const kandidat = records.map((r) => (r.data.barcode ?? '').trim()).filter(Boolean);
    if (kandidat.length) {
      const res = await c.query<{ barcode: string; sku: string }>(
        `select b.barcode, i.sku from item_barcode b join item i on i.id = b.item_id
          where i.tenant_id = $1 and b.barcode = any($2::text[])`,
        [tenantId, kandidat],
      );
      for (const row of res.rows) barcodeDipakai.set(row.barcode, row.sku);
    }
  }

  const dilihat = new Map<string, number>();
  return records.map(({ line, data }) => {
    const sku = (data.sku ?? '').trim();
    const name = (data.name ?? '').trim();
    const uom = (data.base_uom ?? '').trim().toUpperCase();
    const tracking = (data.tracking_mode ?? 'NONE').trim().toUpperCase() || 'NONE';
    const barcode = (data.barcode ?? '').trim() || null;

    const dasar: PeriksaItem = {
      line,
      sku,
      name,
      category: data.category?.trim() || null,
      uom,
      tracking,
      minStok: num(data.min_stock),
      reorder: num(data.reorder_point),
      prefix: data.serial_prefix?.trim() || null,
      barcode,
      status: 'baru',
    };

    if (!sku) return { ...dasar, status: 'galat', message: 'SKU kosong' };
    if (dilihat.has(sku.toUpperCase())) {
      return { ...dasar, status: 'galat', message: `SKU ganda di file ini (juga di baris ${dilihat.get(sku.toUpperCase())})` };
    }
    dilihat.set(sku.toUpperCase(), line);
    if (name.length < 2) return { ...dasar, status: 'galat', message: 'Nama minimal 2 karakter' };
    if (!uoms.has(uom)) return { ...dasar, status: 'galat', message: `Satuan "${uom || '—'}" tidak dikenal (lihat daftar satuan)` };
    if (!TRACKING.includes(tracking)) {
      return { ...dasar, status: 'galat', message: `tracking_mode "${tracking}" harus NONE, LOT, SERIAL, atau LOT_SERIAL` };
    }
    if (tracking.includes('SERIAL') && !dasar.prefix) {
      return { ...dasar, status: 'galat', message: 'Barang berserial wajib mengisi serial_prefix' };
    }
    if (data.min_stock && dasar.minStok === null) return { ...dasar, status: 'galat', message: `min_stock "${data.min_stock}" bukan angka` };
    if (data.reorder_point && dasar.reorder === null) {
      return { ...dasar, status: 'galat', message: `reorder_point "${data.reorder_point}" bukan angka` };
    }
    if (barcode) {
      const pemilik = barcodeDipakai.get(barcode);
      if (pemilik && pemilik.toUpperCase() !== sku.toUpperCase()) {
        return { ...dasar, status: 'galat', message: `Barcode "${barcode}" sudah dipakai SKU ${pemilik}` };
      }
    }
    return { ...dasar, status: ada.has(sku.toUpperCase()) ? 'perbarui' : 'baru' };
  });
}

export async function simpanItems(tenantId: string, userId: string, rows: PeriksaItem[]) {
  let dibuat = 0;
  let diperbarui = 0;
  const gagal: { line: number; sku: string; message: string }[] = [];

  for (const row of rows) {
    if (row.status === 'galat') continue;
    try {
      const hasil = await tx(async (c) => {
        const res = await c.query<{ id: string; inserted: boolean }>(
          `insert into item (tenant_id, sku, name, category, tracking_mode, base_uom, min_stock, reorder_point, serial_prefix)
           values ($1,$2,$3,$4,$5::tracking_mode,$6,coalesce($7,0),coalesce($8,0),$9)
           on conflict (tenant_id, sku) do update set
             name = excluded.name,
             category = coalesce(excluded.category, item.category),
             tracking_mode = excluded.tracking_mode,
             base_uom = excluded.base_uom,
             min_stock = excluded.min_stock,
             reorder_point = excluded.reorder_point,
             serial_prefix = coalesce(excluded.serial_prefix, item.serial_prefix),
             is_active = true,
             updated_at = now()
           returning id::text, (xmax = 0) as inserted`,
          [tenantId, row.sku, row.name, row.category, row.tracking, row.uom, row.minStok, row.reorder, row.prefix],
        );
        const head = res.rows[0]!;
        await c.query(
          `insert into item_uom (item_id, uom_code, factor, is_base) values ($1,$2,1,true)
           on conflict (item_id, uom_code) do nothing`,
          [head.id, row.uom],
        );
        await c.query(
          `insert into item_barcode (item_id, barcode, uom_code, is_primary) values ($1,$2,$3,true)
           on conflict (item_id, barcode) do nothing`,
          [head.id, row.barcode ?? row.sku, row.uom],
        );
        return head;
      });
      if (hasil.inserted) dibuat += 1;
      else diperbarui += 1;
    } catch (err) {
      gagal.push({ line: row.line, sku: row.sku, message: (err as Error).message });
    }
  }
  return { dibuat, diperbarui, gagal };
}

// ---------------------------------------------------------------------------
// Zona & bin
// ---------------------------------------------------------------------------
const ABC = ['A', 'B', 'C'];
// sesuai enum location_type di database
const TIPE_LOKASI = ['SHELF', 'BIN', 'FLOOR', 'DOCK', 'STAGING'];
// sesuai enum zone_purpose di database
const TUJUAN_ZONA = ['PICKING', 'STORAGE', 'DISPATCH', 'RETURN', 'QUARANTINE', 'RECEIVING', 'STAGING'];

export type PeriksaLokasi = {
  line: number;
  zoneCode: string;
  zoneName: string | null;
  zonePurpose: string;
  binCode: string;
  type: string;
  aisle: string | null;
  rack: string | null;
  level: string | null;
  pickOrder: number | null;
  abc: string | null;
  maxQty: number | null;
  status: StatusBaris;
  message?: string;
};

export async function periksaLokasi(
  c: pg.PoolClient,
  siteId: string,
  records: { line: number; data: Record<string, string> }[],
): Promise<PeriksaLokasi[]> {
  const zona = new Map(
    (
      await c.query<{ code: string }>(`select code from zone where site_id = $1`, [siteId])
    ).rows.map((r) => [r.code.toUpperCase(), true]),
  );
  const bin = new Set(
    (
      await c.query<{ code: string }>(`select code from location where site_id = $1`, [siteId])
    ).rows.map((r) => r.code.toUpperCase()),
  );

  const dilihat = new Map<string, number>();
  // kode zona -> nama yang dipakai di file ini (boleh berulang untuk banyak bin,
  // yang tidak boleh adalah satu kode dengan dua nama berbeda)
  const zonaDilihat = new Map<string, { line: number; name: string }>();

  return records.map(({ line, data }) => {
    const zoneCode = (data.zone_code ?? '').trim().toUpperCase();
    const zoneName = data.zone_name?.trim() || null;
    const zonePurpose = (data.zone_purpose ?? 'STORAGE').trim().toUpperCase() || 'STORAGE';
    const binCode = (data.bin_code ?? data.code ?? '').trim().toUpperCase();
    const type = (data.type ?? 'BIN').trim().toUpperCase() || 'BIN';
    const abc = (data.abc_class ?? '').trim().toUpperCase() || null;

    const dasar: PeriksaLokasi = {
      line,
      zoneCode,
      zoneName,
      zonePurpose,
      binCode,
      type,
      aisle: data.aisle?.trim() || binCode.split('-')[0] || null,
      rack: data.rack?.trim() || binCode.split('-')[1] || null,
      level: data.level?.trim() || binCode.split('-')[2] || null,
      pickOrder: num(data.pick_order),
      abc,
      maxQty: num(data.max_qty),
      status: 'baru',
    };

    if (!zoneCode) return { ...dasar, status: 'galat', message: 'zone_code kosong' };
    if (!binCode) return { ...dasar, status: 'galat', message: 'bin_code kosong' };
    if (!TUJUAN_ZONA.includes(zonePurpose)) {
      return { ...dasar, status: 'galat', message: `zone_purpose "${zonePurpose}" harus salah satu: ${TUJUAN_ZONA.join(', ')}` };
    }
    if (!TIPE_LOKASI.includes(type)) {
      return { ...dasar, status: 'galat', message: `type "${type}" harus salah satu: ${TIPE_LOKASI.join(', ')}` };
    }
    if (abc && !ABC.includes(abc)) return { ...dasar, status: 'galat', message: `abc_class "${abc}" harus A, B, atau C` };
    if (data.max_qty && dasar.maxQty === null) return { ...dasar, status: 'galat', message: `max_qty "${data.max_qty}" bukan angka` };
    if (data.pick_order && dasar.pickOrder === null) {
      return { ...dasar, status: 'galat', message: `pick_order "${data.pick_order}" bukan angka` };
    }
    if (dilihat.has(binCode)) {
      return { ...dasar, status: 'galat', message: `bin ganda di file ini (juga di baris ${dilihat.get(binCode)})` };
    }
    dilihat.set(binCode, line);

    const zonaBaru = !zona.has(zoneCode);
    if (zonaBaru) {
      const sebelumnya = zonaDilihat.get(zoneCode);
      if (sebelumnya) {
        // baris kedua dan seterusnya untuk zona yang sama: sah, asalkan namanya konsisten
        if (zoneName && sebelumnya.name && zoneName !== sebelumnya.name) {
          return {
            ...dasar,
            status: 'galat',
            message: `zona ${zoneCode} di baris ${sebelumnya.line} bernama "${sebelumnya.name}", di sini "${zoneName}"`,
          };
        }
        if (!sebelumnya.name && !zoneName) {
          return {
            ...dasar,
            status: 'galat',
            message: `zona ${zoneCode} belum ada — isi zone_name minimal di baris ${sebelumnya.line}`,
          };
        }
      } else {
        if (!zoneName) {
          return { ...dasar, status: 'galat', message: `zona ${zoneCode} belum ada — isi zone_name untuk membuatnya` };
        }
        zonaDilihat.set(zoneCode, { line, name: zoneName });
      }
    }

    return { ...dasar, status: bin.has(binCode) ? 'perbarui' : 'baru' };
  });
}

export async function simpanLokasi(siteId: string, tenantId: string, rows: PeriksaLokasi[]) {
  let dibuat = 0;
  let diperbarui = 0;
  let zonaDibuat = 0;
  const gagal: { line: number; sku: string; message: string }[] = [];

  for (const row of rows) {
    if (row.status === 'galat') continue;
    try {
      await tx(async (c) => {
        // zona: buat kalau belum ada (nama sudah divalidasi)
        const z = await c.query<{ id: string; inserted: boolean }>(
          `insert into zone (site_id, code, name, purpose)
           values ($1,$2,$3,$4::zone_purpose)
           on conflict (site_id, code) do update set name = zone.name
           returning id::text, (xmax = 0) as inserted`,
          [siteId, row.zoneCode, row.zoneName ?? row.zoneCode, row.zonePurpose],
        );
        if (z.rows[0]!.inserted) zonaDibuat += 1;

        const res = await c.query<{ inserted: boolean }>(
          `insert into location (site_id, zone_id, code, type, aisle, rack, level, pick_order, abc_class, max_qty)
           values ($1,$2,$3,$4::location_type,$5,$6,$7,coalesce($8,0),$9,$10)
           on conflict (site_id, code) do update set
             zone_id = excluded.zone_id,
             type = excluded.type,
             aisle = coalesce(excluded.aisle, location.aisle),
             rack = coalesce(excluded.rack, location.rack),
             level = coalesce(excluded.level, location.level),
             pick_order = excluded.pick_order,
             abc_class = coalesce(excluded.abc_class, location.abc_class),
             max_qty = coalesce(excluded.max_qty, location.max_qty),
             is_active = true
           returning (xmax = 0) as inserted`,
          [
            siteId, z.rows[0]!.id, row.binCode, row.type, row.aisle, row.rack, row.level,
            row.pickOrder, row.abc, row.maxQty,
          ],
        );
        if (res.rows[0]!.inserted) dibuat += 1;
        else diperbarui += 1;
      });
    } catch (err) {
      gagal.push({ line: row.line, sku: row.binCode, message: (err as Error).message });
    }
  }
  return { dibuat, diperbarui, zonaDibuat, gagal };
}

// ---------------------------------------------------------------------------
// Template
// ---------------------------------------------------------------------------
export const TEMPLATE: Record<string, { nama: string; csv: string }> = {
  items: {
    nama: 'template-barang.csv',
    csv: [
      'sku,name,category,base_uom,tracking_mode,min_stock,reorder_point,serial_prefix,barcode',
      'SPR-BRG-021,Bearing 6205,Spare part,PCS,NONE,10,25,,8991234567890',
      'ELK-LAP-002,Laptop Lenovo ThinkPad,Elektronik,UNIT,SERIAL,,2,LAP,',
      'OLI-MES-003,Oli Mesin 1L,Bahan habis pakai,LTR,NONE,24,48,,',
    ].join('\n'),
  },
  locations: {
    nama: 'template-zona-bin.csv',
    csv: [
      'zone_code,zone_name,zone_purpose,bin_code,type,aisle,rack,level,pick_order,abc_class,max_qty',
      'PCK,Picking,PICKING,PCK-A-01-1,BIN,A,01,1,10,A,120',
      'PCK,Picking,PICKING,PCK-A-01-2,BIN,A,01,2,20,A,120',
      'RCV,Receiving,RECEIVING,DOCK-02,DOCK,,,,5,,',
    ].join('\n'),
  },
};

/** Kolom wajib per jenis — dipakai saat memeriksa header. */
export const KOLOM_WAJIB: Record<string, string[]> = {
  items: ['sku', 'name', 'base_uom'],
  locations: ['zone_code', 'bin_code'],
};

export async function uomTersedia(): Promise<string[]> {
  return (await q<{ code: string }>(`select code from uom order by code`)).map((r) => r.code);
}
