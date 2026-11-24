-- =============================================================================
-- GudangOS — Migration 0014: pengerasan operasional
-- =============================================================================
-- Tiga hal yang membuat aplikasi ini belum layak dipercaya menyimpan uang:
--   1. login bisa ditebak tanpa batas (tidak ada throttle)
--   2. jejak audit tersimpan tapi tidak bisa dibaca dari aplikasi
--   3. tidak ada catatan backup — tidak ada cara menjawab "kapan terakhir aman?"
begin;

-- ---------------------------------------------------------------------------
-- 1. Pembatasan percobaan login
-- ---------------------------------------------------------------------------
create table if not exists login_attempt (
  id          bigserial primary key,
  email       text not null,
  ip_address  inet,
  success     boolean not null,
  reason      text,
  created_at  timestamptz not null default now()
);
create index if not exists ix_login_attempt_email on login_attempt (lower(email), created_at desc);
create index if not exists ix_login_attempt_ip on login_attempt (ip_address, created_at desc);
create index if not exists ix_login_attempt_created on login_attempt (created_at desc);

-- ---------------------------------------------------------------------------
-- 2. Izin membaca jejak audit
-- ---------------------------------------------------------------------------
insert into permission (code, description, module)
values ('audit.read', 'Melihat jejak audit (siapa mengubah apa, kapan)', 'ADMIN')
on conflict (code) do nothing;

update permission set module = 'ADMIN' where code like 'audit.%';

-- ADMIN dan AUDITOR boleh membaca; role lain tidak.
insert into role_permission (role_id, permission_code)
select r.id, 'audit.read'
  from role r
 where r.code in ('ADMIN', 'AUDITOR')
on conflict do nothing;

-- ---------------------------------------------------------------------------
-- 3. Catatan backup (dipakai dashboard: kapan terakhir backup, berhasil atau tidak)
-- ---------------------------------------------------------------------------
create table if not exists backup_run (
  id          uuid primary key default gen_random_uuid(),
  started_at  timestamptz not null default now(),
  finished_at timestamptz,
  file_path   text,
  size_bytes  bigint,
  ok          boolean not null default false,
  trigger_by  text not null default 'JADWAL',   -- JADWAL | MANUAL
  actor_user_id uuid references app_user(id),
  detail      text
);
create index if not exists ix_backup_run_time on backup_run (started_at desc);

-- ---------------------------------------------------------------------------
-- 4. Index untuk pencarian audit (tanpa ini, filter tanggal akan memindai tabel)
-- ---------------------------------------------------------------------------
create index if not exists ix_audit_created on audit_log (tenant_id, created_at desc);
create index if not exists ix_audit_action on audit_log (tenant_id, action, created_at desc);
create index if not exists ix_audit_actor on audit_log (tenant_id, actor_user_id, created_at desc);

commit;
