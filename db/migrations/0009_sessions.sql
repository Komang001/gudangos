-- =============================================================================
-- GudangOS — Migration 0009: sesi & perangkat
--   Token JWT sekarang membawa `jti`; setiap jti punya baris di tabel ini
--   sehingga sesi bisa dicabut (logout, HP hilang, ganti perangkat).
-- =============================================================================
begin;

create table if not exists user_session (
  id            uuid primary key default gen_random_uuid(),
  tenant_id     uuid not null references tenant(id) on delete cascade,
  user_id       uuid not null references app_user(id) on delete cascade,
  jti           uuid not null unique,
  device_code   text,
  platform      text,
  user_agent    text,
  ip_address    inet,
  created_at    timestamptz not null default now(),
  last_seen_at  timestamptz not null default now(),
  expires_at    timestamptz not null,
  revoked_at    timestamptz,
  revoked_by    uuid references app_user(id),
  revoked_reason text
);

create index if not exists ix_session_user on user_session (tenant_id, user_id, revoked_at);
create index if not exists ix_session_active on user_session (jti) where revoked_at is null;
create index if not exists ix_session_device on user_session (tenant_id, device_code) where revoked_at is null;

commit;
