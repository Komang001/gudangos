import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { q, q1, tx } from '../../db.ts';
import { hashPassword, verifyPassword } from '../../auth.ts';
import { authenticate, HttpError, requirePerm, sendError } from '../../http.ts';

/**
 * Manajemen pengguna.
 *
 * Prinsip:
 *  - Akun tidak dihapus, hanya dinonaktifkan (SUSPENDED/DISABLED) supaya jejak
 *    audit dan riwayat tugas tetap utuh.
 *  - Password disimpan sebagai hash scrypt; tidak pernah dikembalikan ke klien.
 *  - Setiap perubahan menulis audit_log.
 */

const PASSWORD_MIN = 10;

export function assertPasswordOk(password: string, email: string) {
  if (password.length < PASSWORD_MIN) {
    throw new HttpError(400, `Password minimal ${PASSWORD_MIN} karakter`, 'weak_password');
  }
  if (!/[A-Za-z]/.test(password) || !/[0-9]/.test(password)) {
    throw new HttpError(400, 'Password harus mengandung huruf dan angka', 'weak_password');
  }
  const local = email.split('@')[0]?.toLowerCase() ?? '';
  const lowered = password.toLowerCase();
  // Tolak password yang memuat bagian email (lengkap maupun potongan >= 4 huruf).
  const pieces = [local, ...local.split(/[._-]/).filter((s) => s.length >= 4)];
  if (pieces.some((p) => p && lowered.includes(p))) {
    throw new HttpError(400, 'Password tidak boleh memuat bagian dari email', 'weak_password');
  }
  const banned = new Set(['password123', 'gudangos123', '12345678910', 'qwerty12345']);
  if (banned.has(password.toLowerCase())) {
    throw new HttpError(400, 'Password terlalu mudah ditebak', 'weak_password');
  }
}

const assignmentSchema = z.object({
  role_id: z.string().uuid(),
  site_id: z.string().uuid().nullable().optional(),
});

const createSchema = z.object({
  email: z.string().email(),
  full_name: z.string().min(2),
  password: z.string().min(1),
  status: z.enum(['ACTIVE', 'SUSPENDED', 'DISABLED']).default('ACTIVE'),
  must_change_password: z.boolean().default(true),
  assignments: z.array(assignmentSchema).default([]),
});

const updateSchema = z.object({
  full_name: z.string().min(2).optional(),
  status: z.enum(['ACTIVE', 'SUSPENDED', 'DISABLED']).optional(),
});

const passwordSchema = z.object({ password: z.string().min(1) });
const selfPasswordSchema = z.object({
  current_password: z.string().min(1),
  new_password: z.string().min(1),
});

export async function userRoutes(app: FastifyInstance) {
  /** Daftar pengguna lengkap dengan status, login terakhir, dan peran. */
  app.get('/api/v1/users', async (req, reply) => {
    try {
      const ctx = await authenticate(req);
      requirePerm(ctx, 'rbac.read');
      const rows = await q<{
        id: string; email: string; full_name: string; status: string;
        last_login_at: string | null; created_at: string; must_change_password: boolean;
        roles: { role_id: string; role_code: string; site_id: string | null; site_code: string | null }[];
      }>(
        `select u.id::text, u.email, u.full_name, u.status::text, u.last_login_at, u.created_at,
                u.must_change_password,
                coalesce(
                  (select json_agg(json_build_object(
                            'role_id', ur.role_id::text,
                            'role_code', r.code,
                            'site_id', ur.site_id::text,
                            'site_code', s.code) order by r.code)
                     from user_role ur
                     join role r on r.id = ur.role_id
                     left join site s on s.id = ur.site_id
                    where ur.user_id = u.id),
                  '[]'::json) as roles
           from app_user u
          where u.tenant_id = $1
          order by u.status, u.full_name`,
        [ctx.tid],
      );
      return reply.send({ data: rows });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  /** Buat pengguna baru + langsung tetapkan peran dan lingkup gudangnya. */
  app.post('/api/v1/users', async (req, reply) => {
    try {
      const ctx = await authenticate(req);
      requirePerm(ctx, 'user.manage');
      const body = createSchema.parse(req.body ?? {});
      assertPasswordOk(body.password, body.email);

      const created = await tx(async (c) => {
        const dup = await c.query(
          `select 1 from app_user where tenant_id = $1 and lower(email) = lower($2)`,
          [ctx.tid, body.email],
        );
        if (dup.rows[0]) throw new HttpError(409, 'Email sudah dipakai pengguna lain', 'duplicate_email');

        for (const a of body.assignments) {
          const role = await c.query(`select id from role where id = $1 and tenant_id = $2`, [a.role_id, ctx.tid]);
          if (!role.rows[0]) throw new HttpError(400, 'Role tidak dikenal', 'unknown_role');
          if (a.site_id) {
            const site = await c.query(`select id from site where id = $1 and tenant_id = $2`, [a.site_id, ctx.tid]);
            if (!site.rows[0]) throw new HttpError(400, 'Site tidak dikenal', 'unknown_site');
          }
        }

        const user = await c.query<{ id: string }>(
          `insert into app_user
             (tenant_id, email, full_name, password_hash, status, must_change_password, updated_by)
           values ($1, lower($2), $3, $4, $5::user_status, $6, $7)
           returning id::text`,
          [
            ctx.tid, body.email, body.full_name, await hashPassword(body.password),
            body.status, body.must_change_password, ctx.sub,
          ],
        );
        const id = user.rows[0]!.id;

        for (const a of body.assignments) {
          await c.query(
            `insert into user_role (user_id, role_id, site_id) values ($1,$2,$3) on conflict do nothing`,
            [id, a.role_id, a.site_id ?? null],
          );
        }

        await c.query(
          `insert into audit_log (tenant_id, actor_user_id, action, entity_type, entity_id, after_data, ip_address)
           values ($1,$2,'user.create','app_user',$3,$4::jsonb,$5::inet)`,
          [
            ctx.tid, ctx.sub, id,
            JSON.stringify({
              email: body.email.toLowerCase(),
              full_name: body.full_name,
              status: body.status,
              assignments: body.assignments.length,
            }),
            req.ip,
          ],
        );

        return { id, email: body.email.toLowerCase(), full_name: body.full_name, status: body.status, assignments: body.assignments.length };
      });

      return reply.status(201).send(created);
    } catch (err) {
      const e = err as { code?: string };
      if (e.code === '23505') return sendError(reply, new HttpError(409, 'Email sudah dipakai pengguna lain', 'duplicate_email'));
      return sendError(reply, err);
    }
  });

  /** Ubah nama atau status akun (menonaktifkan = SUSPENDED/DISABLED). */
  app.put('/api/v1/users/:id', async (req, reply) => {
    try {
      const ctx = await authenticate(req);
      requirePerm(ctx, 'user.manage');
      const { id } = req.params as { id: string };
      const body = updateSchema.parse(req.body ?? {});
      if (!body.full_name && !body.status) throw new HttpError(400, 'Tidak ada perubahan', 'empty_update');

      const out = await tx(async (c) => {
        const before = await c.query<{ email: string; full_name: string; status: string }>(
          `select email, full_name, status::text from app_user where id = $1 and tenant_id = $2 for update`,
          [id, ctx.tid],
        );
        const prev = before.rows[0];
        if (!prev) throw new HttpError(404, 'Pengguna tidak ditemukan', 'not_found');

        // Jangan sampai tenant kehilangan admin terakhir.
        if (body.status && body.status !== 'ACTIVE') {
          const admins = await c.query<{ n: string }>(
            `select count(distinct u.id)::text as n
               from app_user u
               join user_role ur on ur.user_id = u.id
               join role r on r.id = ur.role_id
               join role_permission rp on rp.role_id = r.id
              where u.tenant_id = $1 and u.status = 'ACTIVE' and rp.permission_code = 'user.manage'
                and u.id <> $2`,
            [ctx.tid, id],
          );
          if (Number(admins.rows[0]?.n ?? 0) === 0) {
            throw new HttpError(409, 'Tidak bisa menonaktifkan admin terakhir', 'last_admin');
          }
        }

        await c.query(
          `update app_user
              set full_name = coalesce($3, full_name),
                  status = coalesce($4::user_status, status),
                  deactivated_at = case when $4 is not null and $4 <> 'ACTIVE' then now()
                                        when $4 = 'ACTIVE' then null
                                        else deactivated_at end,
                  updated_at = now(),
                  updated_by = $5
            where id = $1 and tenant_id = $2`,
          [id, ctx.tid, body.full_name ?? null, body.status ?? null, ctx.sub],
        );

        await c.query(
          `insert into audit_log (tenant_id, actor_user_id, action, entity_type, entity_id, before_data, after_data, ip_address)
           values ($1,$2,'user.update','app_user',$3,$4::jsonb,$5::jsonb,$6::inet)`,
          [ctx.tid, ctx.sub, id, JSON.stringify(prev), JSON.stringify(body), req.ip],
        );

        return { id, ...prev, ...body };
      });

      return reply.send(out);
    } catch (err) {
      return sendError(reply, err);
    }
  });

  /** Reset password oleh admin — pengguna wajib menggantinya saat login berikutnya. */
  app.post('/api/v1/users/:id/password', async (req, reply) => {
    try {
      const ctx = await authenticate(req);
      requirePerm(ctx, 'user.manage');
      const { id } = req.params as { id: string };
      const body = passwordSchema.parse(req.body ?? {});

      const target = await q1<{ email: string }>(
        `select email from app_user where id = $1 and tenant_id = $2`,
        [id, ctx.tid],
      );
      if (!target) throw new HttpError(404, 'Pengguna tidak ditemukan', 'not_found');
      assertPasswordOk(body.password, target.email);

      await tx(async (c) => {
        await c.query(
          `update app_user
              set password_hash = $3, must_change_password = true,
                  password_changed_at = now(), updated_at = now(), updated_by = $4
            where id = $1 and tenant_id = $2`,
          [id, ctx.tid, await hashPassword(body.password), ctx.sub],
        );
        await c.query(
          `insert into audit_log (tenant_id, actor_user_id, action, entity_type, entity_id, ip_address)
           values ($1,$2,'user.password_reset','app_user',$3,$4::inet)`,
          [ctx.tid, ctx.sub, id, req.ip],
        );
      });

      return reply.send({ id, must_change_password: true });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  /** Ganti password sendiri (wajib bila admin baru mereset). */
  app.post('/api/v1/me/password', async (req, reply) => {
    try {
      const ctx = await authenticate(req);
      const body = selfPasswordSchema.parse(req.body ?? {});
      if (body.new_password === body.current_password) {
        throw new HttpError(400, 'Password baru harus berbeda dari yang lama', 'same_password');
      }

      const me = await q1<{ email: string; password_hash: string | null }>(
        `select email, password_hash from app_user where id = $1`,
        [ctx.sub],
      );
      if (!me) throw new HttpError(404, 'Pengguna tidak ditemukan', 'not_found');
      if (!(await verifyPassword(body.current_password, me.password_hash))) {
        throw new HttpError(403, 'Password lama salah', 'wrong_password');
      }
      assertPasswordOk(body.new_password, me.email);

      await tx(async (c) => {
        await c.query(
          `update app_user
              set password_hash = $2, must_change_password = false,
                  password_changed_at = now(), updated_at = now()
            where id = $1`,
          [ctx.sub, await hashPassword(body.new_password)],
        );
        await c.query(
          `insert into audit_log (tenant_id, actor_user_id, action, entity_type, entity_id, ip_address)
           values ($1, $2::uuid, 'user.password_change', 'app_user', $2::text, $3::inet)`,
          [ctx.tid, ctx.sub, req.ip],
        );
      });

      return reply.send({ ok: true, must_change_password: false });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  return app;
}
