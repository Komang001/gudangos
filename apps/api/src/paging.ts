/**
 * Kontrak paging seragam untuk endpoint daftar.
 *
 *   GET ...?q=kata&limit=25&offset=50
 *   → { data: [...], page: { limit, offset, total, halaman, total_halaman } }
 *
 * `limit` dibatasi agar satu permintaan tidak pernah menarik seluruh tabel.
 */
export type Paging = {
  /** teks pencarian apa adanya (null bila kosong) */
  cari: string | null;
  /** pola ILIKE siap pakai (null bila tidak mencari) */
  pola: string | null;
  limit: number;
  offset: number;
};

export type InfoHalaman = {
  limit: number;
  offset: number;
  total: number;
  halaman: number;
  total_halaman: number;
};

export function bacaPaging(req: { query: unknown }, bawaan = 25, maks = 200): Paging {
  const query = (req.query ?? {}) as Record<string, string | undefined>;
  const limitMentah = Number(query.limit ?? bawaan);
  const offsetMentah = Number(query.offset ?? 0);
  const limit = Math.min(Math.max(Number.isFinite(limitMentah) ? Math.floor(limitMentah) : bawaan, 1), maks);
  const offset = Math.max(Number.isFinite(offsetMentah) ? Math.floor(offsetMentah) : 0, 0);
  const teks = (query.q ?? '').trim();
  return {
    cari: teks || null,
    pola: teks ? `%${teks}%` : null,
    limit,
    offset,
  };
}

export function infoHalaman(limit: number, offset: number, total: number): InfoHalaman {
  const totalHalaman = Math.max(1, Math.ceil(total / limit));
  return {
    limit,
    offset,
    total,
    halaman: Math.floor(offset / limit) + 1,
    total_halaman: totalHalaman,
  };
}

/** Angka aman dari hasil count(*) yang dikembalikan sebagai teks oleh pg. */
export function angka(nilai: string | number | null | undefined): number {
  const n = Number(nilai ?? 0);
  return Number.isFinite(n) ? n : 0;
}
