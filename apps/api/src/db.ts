import pg from 'pg';

const { Pool } = pg;

/**
 * Ukuran pool bisa diatur lewat API_PG_POOL. Bawaan 10 cukup untuk ±25 supervisor
 * bersamaan (diukur dengan scripts/load-test.mjs). Naikkan hanya kalau PostgreSQL
 * punya cukup `max_connections` — setiap proses API memakai jatah sendiri.
 */
const poolMax = Math.min(Math.max(Number(process.env.API_PG_POOL ?? 10), 2), 100);

export const pool = new Pool({
  connectionString: process.env.DATABASE_URL ?? 'postgres://postgres@127.0.0.1:55432/gudangos',
  max: poolMax,
  idleTimeoutMillis: 30_000,
});

pool.on('error', (err: Error) => {
  console.error('[db] idle client error', err);
});

/** Query biasa (tanpa transaksi). */
export async function q<T = Record<string, unknown>>(
  text: string,
  params: unknown[] = [],
): Promise<T[]> {
  const res = await pool.query(text, params);
  return res.rows as T[];
}

/** Query satu baris (null bila tidak ada). */
export async function q1<T = Record<string, unknown>>(
  text: string,
  params: unknown[] = [],
): Promise<T | null> {
  const rows = await q<T>(text, params);
  return rows[0] ?? null;
}

/**
 * Jalankan blok kerja dalam satu transaksi DB.
 * Semua penulisan stok WAJIB lewat sini agar balance + ledger selalu konsisten.
 */
export async function tx<T>(fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('begin');
    const out = await fn(client);
    await client.query('commit');
    return out;
  } catch (err) {
    await client.query('rollback').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

/** Ambil nomor dokumen berikutnya secara aman untuk konkurensi. */
export async function nextDocNumber(
  c: pg.PoolClient,
  tenantId: string,
  docType: string,
): Promise<string> {
  const res = await c.query<{ prefix: string; next_value: string }>(
    `update number_sequence set next_value = next_value + 1
       where tenant_id = $1 and doc_type = $2
     returning prefix, next_value - 1 as next_value`,
    [tenantId, docType],
  );
  const row = res.rows[0];
  if (!row) throw Object.assign(new Error(`number_sequence tidak ada untuk ${docType}`), { status: 500 });
  const seq = String(Number(row.next_value)).padStart(6, '0');
  return `${row.prefix}-${new Date().toISOString().slice(0, 4)}-${seq}`;
}
