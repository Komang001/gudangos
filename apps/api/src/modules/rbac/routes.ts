import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { q, q1, tx } from '../../db.ts';
import { authenticate, HttpError, requirePerm, sendError } from '../../http.ts';
import { angka, bacaPaging, infoHalaman } from '../../paging.ts';

/**
 * Pengelolaan RBAC. Sumber kebenaran tetap di database:
 *   permission / role / role_permission / user_role
 * Endpoint di sini hanya membaca & menulis tabel tersebut, dan setiap perubahan diaudit.
 */

const roleCreateSchema = z.object({
  code: z.string().min(2).max(32).regex(/^[A-Z0-9_]+$/, 'Pakai huruf besar, angka, dan garis bawah'),
  name: z.string().min(2),
  description: z.string().optional(),
  permissions: z.array(z.string()).default([]),
});

const roleUpdateSchema = z.object({
  name: z.string().min(2).optional(),
  description: z.string().optional(),
  permissions: z.array(z.string()).optional(),
});

const userRolesSchema = z.object({
  assignments: z
    .array(z.object({ role_id: z.string().uuid(), site_id: z.string().uuid().nullable().optional() }))
    .default([]),
});

export async function rbacRoutes(app: FastifyInstance) {
  /** Daftar permission, dikelompokkan per modul. */
  app.get('/api/v1/rbac/permissions', async (req, reply) => {
    try {
      const ctx = await authenticate(req);
      requirePerm(ctx, 'rbac.read');
      const rows = await q<{ code: string; description: string; module: string }>(
        `select code, description, module from permission order by module, code`,
      );
      const grouped: Record<string, { code: string; description: string }[]> = {};
      for (const r of rows) {
        (grouped[r.module] ??= []).push({ code: r.code, description: r.description });
      }
      return reply.send({ total: rows.length, modules: grouped });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  /** Role + izin yang dimiliki + jumlah pengguna. */
  app.get('/api/v1/rbac/roles', async (req, reply) => {
    try {
      const ctx = await authenticate(req);
      requirePerm(ctx, 'rbac.read');
      const roles = await q<{
        id: string; code: string; name: string; description: string | null; is_system: boolean;
        permission_count: string; user_count: string;
      }>(
        `select r.id::text, r.code, r.name, r.description, r.is_system,
                (select count(*) from role_permission rp where rp.role_id = r.id)::text as permission_count,
                (select count(*) from user_role ur where ur.role_id = r.id)::text as user_count
           from role r where r.tenant_id = $1 order by r.is_system desc, r.code`,
        [ctx.tid],
      );
      const perms = await q<{ role_id: string; permission_code: string }>(
        `select rp.role_id::text, rp.permission_code
           from role_permission rp join role r on r.id = rp.role_id
          where r.tenant_id = $1`,
        [ctx.tid],
      );
      const byRole: Record<string, string[]> = {};
      for (const p of perms) (byRole[p.role_id] ??= []).push(p.permission_code);

      return reply.send({
        data: roles.map((r) => ({
          ...r,
          permission_count: Number(r.permission_count),
          user_count: Number(r.user_count),
          permissions: (byRole[r.id] ?? []).sort(),
        })),
      });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  /** Matriks role x permission (dibaca dari view v_rbac_matrix di database). */
  app.get('/api/v1/rbac/matrix', async (req, reply) => {
    try {
      const ctx = await authenticate(req);
      requirePerm(ctx, 'rbac.read');
      const rows = await q<{
        role_id: string; role_code: string; role_name: string; is_system: boolean;
        permission_code: string; permission_module: string; granted: boolean;
      }>(
        `select role_id::text, role_code, role_name, is_system, permission_code, permission_module, granted
           from v_rbac_matrix where tenant_id = $1
          order by role_code, permission_module, permission_code`,
        [ctx.tid],
      );

      const roles = [...new Map(rows.map((r) => [r.role_id, { id: r.role_id, code: r.role_code, name: r.role_name, is_system: r.is_system }])).values()];
      const permissions = [...new Map(rows.map((r) => [r.permission_code, { code: r.permission_code, module: r.permission_module }])).values()];
      const granted = rows.filter((r) => r.granted).map((r) => ({ role_id: r.role_id, permission_code: r.permission_code }));

      return reply.send({ roles, permissions, granted });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  /** Buat role baru beserta izinnya. */
  app.post('/api/v1/rbac/roles', async (req, reply) => {
    try {
      const ctx = await authenticate(req);
      requirePerm(ctx, 'user.manage');
      const body = roleCreateSchema.parse(req.body ?? {});

      const created = await tx(async (c) => {
        const role = await c.query<{ id: string }>(
          `insert into role (tenant_id, code, name, description) values ($1,$2,$3,$4) returning id::text`,
          [ctx.tid, body.code, body.name, body.description ?? null],
        );
        const roleId = role.rows[0]!.id;

        for (const code of new Set(body.permissions)) {
          const exists = await c.query(`select 1 from permission where code = $1`, [code]);
          if (!exists.rows[0]) throw new HttpError(400, `Permission tidak dikenal: ${code}`, 'unknown_permission');
          await c.query(`insert into role_permission (role_id, permission_code) values ($1,$2) on conflict do nothing`, [
            roleId, code,
          ]);
        }

        await c.query(
          `insert into audit_log (tenant_id, actor_user_id, action, entity_type, entity_id, after_data)
           values ($1,$2,'rbac.role.create','role',$3,$4::jsonb)`,
          [ctx.tid, ctx.sub, roleId, JSON.stringify({ code: body.code, permissions: body.permissions })],
        );
        return { id: roleId, code: body.code, name: body.name, permissions: body.permissions.length };
      });

      return reply.status(201).send(created);
    } catch (err) {
      const e = err as { code?: string };
      if (e.code === '23505') return sendError(reply, new HttpError(409, 'Kode role sudah dipakai', 'duplicate_role'));
      return sendError(reply, err);
    }
  });

  /** Ubah nama/deskripsi dan GANTI seluruh izin role. */
  app.put('/api/v1/rbac/roles/:id', async (req, reply) => {
    try {
      const ctx = await authenticate(req);
      requirePerm(ctx, 'user.manage');
      const { id } = req.params as { id: string };
      const body = roleUpdateSchema.parse(req.body ?? {});

      const out = await tx(async (c) => {
        const role = await c.query<{ code: string; is_system: boolean }>(
          `select code, is_system from role where id = $1 and tenant_id = $2 for update`,
          [id, ctx.tid],
        );
        const row = role.rows[0];
        if (!row) throw new HttpError(404, 'Role tidak ditemukan', 'not_found');
        if (row.code === 'ADMIN') {
          throw new HttpError(409, 'Role ADMIN dilindungi: haknya tidak boleh diubah lewat API', 'protected_role');
        }

        if (body.name || body.description !== undefined) {
          await c.query(`update role set name = coalesce($2, name), description = coalesce($3, description) where id = $1`, [
            id, body.name ?? null, body.description ?? null,
          ]);
        }

        if (body.permissions) {
          for (const code of body.permissions) {
            const exists = await c.query(`select 1 from permission where code = $1`, [code]);
            if (!exists.rows[0]) throw new HttpError(400, `Permission tidak dikenal: ${code}`, 'unknown_permission');
          }
          await c.query(`delete from role_permission where role_id = $1`, [id]);
          for (const code of new Set(body.permissions)) {
            await c.query(`insert into role_permission (role_id, permission_code) values ($1,$2)`, [id, code]);
          }
        }

        await c.query(
          `insert into audit_log (tenant_id, actor_user_id, action, entity_type, entity_id, after_data)
           values ($1,$2,'rbac.role.update','role',$3,$4::jsonb)`,
          [ctx.tid, ctx.sub, id, JSON.stringify(body)],
        );

        const count = await c.query<{ n: string }>(`select count(*)::text as n from role_permission where role_id = $1`, [id]);
        return { id, code: row.code, permissions: Number(count.rows[0]?.n ?? 0) };
      });

      return reply.send(out);
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.delete('/api/v1/rbac/roles/:id', async (req, reply) => {
    try {
      const ctx = await authenticate(req);
      requirePerm(ctx, 'user.manage');
      const { id } = req.params as { id: string };

      const out = await tx(async (c) => {
        const role = await c.query<{ code: string; is_system: boolean }>(
          `select code, is_system from role where id = $1 and tenant_id = $2 for update`,
          [id, ctx.tid],
        );
        const row = role.rows[0];
        if (!row) throw new HttpError(404, 'Role tidak ditemukan', 'not_found');
        if (row.is_system) throw new HttpError(409, 'Role sistem tidak boleh dihapus', 'protected_role');

        const used = await c.query<{ n: string }>(`select count(*)::text as n from user_role where role_id = $1`, [id]);
        if (Number(used.rows[0]?.n ?? 0) > 0) {
          throw new HttpError(409, 'Role masih dipakai pengguna', 'role_in_use');
        }

        await c.query(`delete from role where id = $1`, [id]);
        await c.query(
          `insert into audit_log (tenant_id, actor_user_id, action, entity_type, entity_id, after_data)
           values ($1,$2,'rbac.role.delete','role',$3,$4::jsonb)`,
          [ctx.tid, ctx.sub, id, JSON.stringify({ code: row.code })],
        );
        return { id, deleted: true };
      });

      return reply.send(out);
    } catch (err) {
      return sendError(reply, err);
    }
  });

  /** Pengguna + role & batas site-nya. */
  app.get('/api/v1/rbac/users', async (req, reply) => {
    try {
      const ctx = await authenticate(req);
      requirePerm(ctx, 'rbac.read');
      const paging = bacaPaging(req, 200, 500);
      const users = await q<{ id: string; email: string; full_name: string; status: string }>(
        `select id::text, email, full_name, status from app_user
          where tenant_id = $1
            and ($2::text is null or email ilike $2 or full_name ilike $2)
          order by full_name
          limit $3 offset $4`,
        [ctx.tid, paging.pola, paging.limit, paging.offset],
      );
      const total = await q1<{ n: string }>(
        `select count(*)::text as n from app_user
          where tenant_id = $1
            and ($2::text is null or email ilike $2 or full_name ilike $2)`,
        [ctx.tid, paging.pola],
      );
      const assignments = await q<{ user_id: string; role_id: string; role_code: string; site_id: string | null; site_code: string | null }>(
        `select ur.user_id::text, ur.role_id::text, r.code as role_code, ur.site_id::text, s.code as site_code
           from user_role ur
           join role r on r.id = ur.role_id
           left join site s on s.id = ur.site_id
          where r.tenant_id = $1`,
        [ctx.tid],
      );
      const byUser: Record<string, typeof assignments> = {};
      for (const a of assignments) (byUser[a.user_id] ??= []).push(a);

      return reply.send({
        data: users.map((u) => ({ ...u, assignments: byUser[u.id] ?? [] })),
        page: infoHalaman(paging.limit, paging.offset, angka(total?.n)),
      });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  /** GANTI seluruh penugasan role seorang pengguna. */
  app.put('/api/v1/rbac/users/:id/roles', async (req, reply) => {
    try {
      const ctx = await authenticate(req);
      requirePerm(ctx, 'user.manage');
      const { id } = req.params as { id: string };
      const body = userRolesSchema.parse(req.body ?? {});

      const out = await tx(async (c) => {
        const user = await c.query(`select id from app_user where id = $1 and tenant_id = $2`, [id, ctx.tid]);
        if (!user.rows[0]) throw new HttpError(404, 'Pengguna tidak ditemukan', 'not_found');

        // Cegah admin mengunci dirinya sendiri: pastikan setelah perubahan ia masih punya user.manage.
        const stillManage = await c.query<{ ok: boolean }>(
          `select exists (
             select 1 from role r join role_permission rp on rp.role_id = r.id
              where r.id = any($1::uuid[]) and rp.permission_code = 'user.manage'
           ) as ok`,
          [body.assignments.map((a) => a.role_id)],
        );
        if (id === ctx.sub && stillManage.rows[0]?.ok !== true) {
          throw new HttpError(409, 'Tidak bisa mencabut izin kelola pengguna dari akun sendiri', 'self_lockout');
        }

        for (const a of body.assignments) {
          const role = await c.query(`select id from role where id = $1 and tenant_id = $2`, [a.role_id, ctx.tid]);
          if (!role.rows[0]) throw new HttpError(400, 'Role tidak dikenal', 'unknown_role');
          if (a.site_id) {
            const site = await c.query(`select id from site where id = $1 and tenant_id = $2`, [a.site_id, ctx.tid]);
            if (!site.rows[0]) throw new HttpError(400, 'Site tidak dikenal', 'unknown_site');
          }
        }

        await c.query(`delete from user_role where user_id = $1`, [id]);
        for (const a of body.assignments) {
          await c.query(`insert into user_role (user_id, role_id, site_id) values ($1,$2,$3)`, [
            id, a.role_id, a.site_id ?? null,
          ]);
        }

        await c.query(
          `insert into audit_log (tenant_id, actor_user_id, action, entity_type, entity_id, after_data)
           values ($1,$2,'rbac.user.roles','app_user',$3,$4::jsonb)`,
          [ctx.tid, ctx.sub, id, JSON.stringify(body.assignments)],
        );
        return { user_id: id, assignments: body.assignments.length };
      });

      return reply.send(out);
    } catch (err) {
      return sendError(reply, err);
    }
  });

  /**
   * Izin efektif pengguna yang sedang login — dibaca lewat fungsi database
   * fn_user_permissions/fn_user_sites, jadi angka di UI selalu sama dengan isi tabel.
   */
  app.get('/api/v1/rbac/me', async (req, reply) => {
    try {
      const ctx = await authenticate(req);
      const perms = await q<{ permission_code: string }>(
        `select permission_code from fn_user_permissions($1) order by permission_code`,
        [ctx.sub],
      );
      const sites = await q<{ site_id: string; code: string; name: string }>(
        `select s.id::text as site_id, s.code, s.name
           from fn_user_sites($1) f join site s on s.id = f.site_id order by s.code`,
        [ctx.sub],
      );
      const roles = await q<{ role_code: string; site_id: string | null }>(
        `select r.code as role_code, ur.site_id::text
           from user_role ur join role r on r.id = ur.role_id
          where ur.user_id = $1 order by r.code`,
        [ctx.sub],
      );
      return reply.send({
        user_id: ctx.sub,
        permissions: perms.map((p) => p.permission_code),
        sites,
        roles,
        global_scope: sites.length === 0,
      });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  return app;
}
