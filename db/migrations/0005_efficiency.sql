-- =============================================================================
-- GudangOS — Migration 0005: mesin efisiensi
--   * replenishment_policy : aturan min/max stok di bin picking
--   * kolom pendukung task interleaving & slotting ABC
-- =============================================================================
begin;

create table replenishment_policy (
  id             uuid primary key default gen_random_uuid(),
  tenant_id      uuid not null references tenant(id) on delete cascade,
  site_id        uuid not null references site(id) on delete cascade,
  item_id        uuid not null references item(id) on delete cascade,
  min_qty        numeric(18,4) not null check (min_qty >= 0),
  max_qty        numeric(18,4) not null check (max_qty > 0),
  source_zone_id uuid references zone(id),          -- zona asal pengambilan (null = semua zona storage)
  target_zone_id uuid references zone(id),          -- zona picking tujuan (null = zona PICKING)
  is_active      boolean not null default true,
  created_at     timestamptz not null default now(),
  unique (tenant_id, site_id, item_id),
  constraint ck_replenish_range check (max_qty > min_qty)
);
create index ix_replenish_active on replenishment_policy (site_id, is_active);

-- Slotting: simpan kapan terakhir kelas ABC dihitung, supaya dashboard tahu datanya segar/tidak.
create table slotting_run (
  id          uuid primary key default gen_random_uuid(),
  tenant_id   uuid not null references tenant(id) on delete cascade,
  site_id     uuid not null references site(id) on delete cascade,
  window_days integer not null default 30,
  items_rated integer not null default 0,
  run_at      timestamptz not null default now(),
  detail      jsonb not null default '{}'::jsonb
);

alter table cycle_count add column if not exists created_at timestamptz not null default now();

-- Dokumen penerimaan butuh waktu dibuat untuk mengukur dock-to-stock.
-- Baris lama diisi waktu migrasi; metrik berlaku mulai titik ini.
alter table receipt add column if not exists created_at timestamptz not null default now();

-- Seed policy demo: barang cepat (bearing) dan barang bernilai tinggi (laptop).
insert into replenishment_policy (tenant_id, site_id, item_id, min_qty, max_qty)
select i.tenant_id, s.id, i.id,
       case when i.tracking_mode = 'NONE' then 20 else 1 end,
       case when i.tracking_mode = 'NONE' then 60 else 3 end
  from item i
  join site s on s.tenant_id = i.tenant_id
 where i.tenant_id = '11111111-1111-1111-1111-111111111111'
on conflict (tenant_id, site_id, item_id) do nothing;

commit;
