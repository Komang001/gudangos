-- =============================================================================
-- GudangOS — Migration 0007: manajemen pengguna
--   * email unik tanpa peduli huruf besar/kecil
--   * kolom untuk memaksa ganti password & jejak perubahan akun
-- =============================================================================
begin;

alter table app_user add column if not exists must_change_password boolean not null default false;
alter table app_user add column if not exists password_changed_at  timestamptz;
alter table app_user add column if not exists updated_at           timestamptz not null default now();
alter table app_user add column if not exists deactivated_at       timestamptz;

-- Satu email hanya boleh sekali per tenant, walau beda kapital.
create unique index if not exists ux_app_user_email_lower
  on app_user (tenant_id, lower(email));

create index if not exists ix_app_user_status on app_user (status);

-- Catat siapa yang terakhir mengubah akun.
alter table app_user add column if not exists updated_by uuid references app_user(id);

commit;
