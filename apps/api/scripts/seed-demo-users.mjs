#!/usr/bin/env node
/**
 * Buat akun demo tambahan supaya alur persetujuan bisa diuji dengan dua orang:
 *   supervisor@gudangos.local / Super#12345  -> role SUPERVISOR (boleh menyetujui penyesuaian)
 *   picker@gudangos.local    / Picker#12345  -> role RECEIVER + PICKER (hanya boleh menghitung)
 *
 * Kenapa perlu: aturan segregation of duties menolak pengaju menyetujui pengajuannya sendiri.
 */
import crypto from 'node:crypto';
import pg from 'pg';

const { Pool } = pg;

// Environment menang; kalau kosong, dibaca dari apps/api/.env (tempat connection string
// sebenarnya). Dengan begitu tidak ada string rahasia yang perlu ditempel di terminal.
const { databaseUrl, koneksiPg } = await import('../../../scripts/env.mjs');
const pool = new Pool(koneksiPg(databaseUrl()));

function hashPassword(pw) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(pw.normalize('NFKC'), salt, 64).toString('hex');
  return `scrypt$${salt}$${hash}`;
}

const users = [
  { email: 'admin@gudangos.local', name: 'Administrator', password: 'Admin#12345', roles: ['ADMIN'] },
  { email: 'supervisor@gudangos.local', name: 'Supervisor Gudang', password: 'Super#12345', roles: ['SUPERVISOR'] },
  { email: 'picker@gudangos.local', name: 'Operator Picking', password: 'Picker#12345', roles: ['RECEIVER', 'PICKER'] },
];

const c = await pool.connect();
try {
  await c.query('begin');
  const tenant = await c.query(`select id::text from tenant where code = 'DEMO'`);
  if (!tenant.rows[0]) throw new Error('Tenant DEMO belum ada — jalankan migrasi 0002_seed.sql');
  const tenantId = tenant.rows[0].id;

  for (const u of users) {
    const user = await c.query(
      `insert into app_user (tenant_id, email, full_name, password_hash, status, must_change_password)
       values ($1,$2,$3,$4,'ACTIVE', false)
       on conflict (tenant_id, email) do update
          set password_hash = excluded.password_hash, status = 'ACTIVE',
              must_change_password = false, deactivated_at = null
       returning id::text`,
      [tenantId, u.email, u.name, hashPassword(u.password)],
    );
    const userId = user.rows[0].id;

    for (const roleCode of u.roles) {
      const role = await c.query(`select id::text from role where tenant_id = $1 and code = $2`, [tenantId, roleCode]);
      if (!role.rows[0]) throw new Error(`Role ${roleCode} belum ada`);
      await c.query(
        `insert into user_role (user_id, role_id, site_id) values ($1,$2,null)
         on conflict (user_id, role_id, coalesce(site_id, '00000000-0000-0000-0000-000000000000'::uuid)) do nothing`,
        [userId, role.rows[0].id],
      );
    }
    console.log(`OK ${u.email} / ${u.password}  (role: ${u.roles.join(', ')})`);
  }

  await c.query('commit');
} catch (err) {
  await c.query('rollback').catch(() => {});
  console.error('GAGAL:', err.message);
  process.exitCode = 1;
} finally {
  c.release();
  await pool.end();
}
