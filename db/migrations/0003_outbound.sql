-- =============================================================================
-- GudangOS — Migration 0003: outbound (wave) & integritas alokasi
-- =============================================================================
begin;

-- ---------------------------------------------------------------------------
-- WAVE: pengelompokan pekerjaan picking (per zona / carrier / jadwal)
-- ---------------------------------------------------------------------------
create table wave (
  id          uuid primary key default gen_random_uuid(),
  tenant_id   uuid not null references tenant(id) on delete cascade,
  site_id     uuid not null references site(id) on delete cascade,
  wave_no     text not null,
  status      doc_status not null default 'OPEN',
  strategy    text not null default 'ZONE',       -- ZONE | CARRIER | ORDER
  order_count integer not null default 0,
  created_by  uuid references app_user(id),
  created_at  timestamptz not null default now(),
  released_at timestamptz,
  closed_at   timestamptz,
  unique (tenant_id, wave_no)
);
create index ix_wave_open on wave (site_id, status, created_at desc);

alter table task add column wave_id uuid references wave(id) on delete set null;
create index ix_task_wave on task (wave_id, seq) where wave_id is not null;

-- ---------------------------------------------------------------------------
-- INTEGRITAS ALOKASI
-- Satu unit serial tidak boleh dialokasikan ke dua order sekaligus.
-- ---------------------------------------------------------------------------
create unique index ux_allocation_active_serial
  on allocation (serial_id)
  where serial_id is not null and status in ('ALLOCATED', 'PICKED');

create index ix_allocation_line_status on allocation (order_line_id, status);
create index ix_allocation_status_loc on allocation (status, location_id);

-- Nomor dokumen wave untuk tenant yang sudah ada
insert into number_sequence (tenant_id, doc_type, prefix, next_value)
select id, 'WAVE', 'WAV', 1 from tenant
on conflict (tenant_id, doc_type) do nothing;

commit;
