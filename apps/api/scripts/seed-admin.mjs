#!/usr/bin/env node
/**
 * Buat/reset akun admin untuk tenant DEMO.
 * Pakai: node scripts/seed-admin.mjs [email] [password]
 */
import crypto from 'node:crypto';
import pg from 'pg';

const { Pool } = pg;
const email = process.argv[2] ?? 'admin@gudangos.local';
const password = process.argv[3] ?? 'Admin#12345';

const pool = new Pool({
  connectionString: process.env.DATABASE_URL ?? 'postgres://postgres@127.0.0.1:55432/gudangos',
});

function hashPassword(pw) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(pw.normalize('NFKC'), salt, 64).toString('hex');
  return `scrypt$${salt}$${hash}`;
}

const c = await pool.connect();
try {
  await c.query('begin');
  const tenant = await c.query(`select id::text from tenant where code = 'DEMO'`);
  if (!tenant.rows[0]) throw new Error('Tenant DEMO belum ada — jalankan migrations/0002_seed.sql');
  const tenantId = tenant.rows[0].id;

  const role = await c.query(`select id::text from role where tenant_id = $1 and code = 'ADMIN'`, [tenantId]);
  if (!role.rows[0]) throw new Error('Role ADMIN belum ada');

  const user = await c.query(
    `insert into app_user (tenant_id, email, full_name, password_hash, status)
     values ($1,$2,'Administrator Gudang',$3,'ACTIVE')
     on conflict (tenant_id, email) do update
        set password_hash = excluded.password_hash, status = 'ACTIVE'
     returning id::text`,
    [tenantId, email, hashPassword(password)],
  );
  const userId = user.rows[0].id;

  await c.query(
    `insert into user_role (user_id, role_id, site_id) values ($1,$2,null)
     on conflict (user_id, role_id, coalesce(site_id, '00000000-0000-0000-0000-000000000000'::uuid)) do nothing`,
    [userId, role.rows[0].id],
  );

  await c.query('commit');
  console.log(`OK admin dibuat: ${email} / ${password} (user ${userId})`);
} catch (err) {
  await c.query('rollback').catch(() => {});
  console.error('GAGAL:', err.message);
  process.exitCode = 1;
} finally {
  c.release();
  await pool.end();
}
