-- =============================================================================
-- GudangOS — Migration 0015: notifikasi operasional
-- =============================================================================
-- Approval menunggu dan stok di bawah minimum sebelumnya hanya "kelihatan kalau
-- dashboard dibuka". Sekarang kejadian itu membuat baris notifikasi yang bisa
-- dilihat di dashboard, dikirim sebagai ringkasan (Telegram, opsional), dan
-- tidak berulang karena setiap notifikasi punya kunci dedupe.
begin;

create table if not exists notification (
  id          uuid primary key default gen_random_uuid(),
  tenant_id   uuid not null references tenant(id) on delete cascade,
  site_id     uuid references site(id) on delete cascade,
  kind        text not null,                       -- APPROVAL_PENDING | APPROVAL_AGING | LOW_STOCK
  severity    text not null default 'INFO',        -- INFO | WARN | CRITICAL
  title       text not null,
  body        text,
  ref_type    text,
  ref_id      uuid,
  dedupe_key  text not null,                       -- kunci anti-duplikat
  created_at  timestamptz not null default now(),
  sent_at     timestamptz,                         -- kapan masuk ringkasan keluar
  read_at     timestamptz,
  read_by     uuid references app_user(id)
);

-- Satu kejadian = satu baris. Scan berulang tidak menumpuk notifikasi.
create unique index if not exists ux_notification_dedupe on notification (tenant_id, dedupe_key);
create index if not exists ix_notification_unread on notification (tenant_id, site_id, created_at desc)
  where read_at is null;
create index if not exists ix_notification_recent on notification (tenant_id, created_at desc);

-- Semua peran boleh melihat notifikasi (operator perlu tahu stoknya menipis).
insert into permission (code, description, module)
values ('notification.read', 'Melihat & menandai notifikasi operasional', 'OPERATIONS')
on conflict (code) do nothing;

insert into role_permission (role_id, permission_code)
select r.id, 'notification.read' from role r
on conflict do nothing;

commit;
