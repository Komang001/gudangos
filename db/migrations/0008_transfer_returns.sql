-- =============================================================================
-- GudangOS — Migration 0008: transfer antar gudang & retur pelanggan (RMA)
--   * transfer dua langkah: DRAFT -> IN_PROGRESS (in-transit) -> CLOSED
--   * retur pelanggan dengan kondisi barang (GOOD/HOLD/QUARANTINE/DAMAGED/SCRAP)
--   * lokasi transit per gudang dibuat otomatis
-- =============================================================================
begin;

-- ---------- transfer antar gudang ----------
create table if not exists stock_transfer (
  id            uuid primary key default gen_random_uuid(),
  tenant_id     uuid not null references tenant(id) on delete cascade,
  transfer_no   text not null,
  from_site_id  uuid not null references site(id),
  to_site_id    uuid not null references site(id),
  status        doc_status not null default 'DRAFT',
  note          text,
  created_by    uuid references app_user(id),
  created_at    timestamptz not null default now(),
  sent_at       timestamptz,
  received_at   timestamptz,
  check (from_site_id <> to_site_id),
  unique (tenant_id, transfer_no)
);

create table if not exists stock_transfer_line (
  id               uuid primary key default gen_random_uuid(),
  transfer_id      uuid not null references stock_transfer(id) on delete cascade,
  line_no          integer not null,
  item_id          uuid not null references item(id),
  lot_id           uuid references lot(id),
  qty              numeric(18,4) not null check (qty > 0),
  uom_code         text not null references uom(code),
  from_location_id uuid not null references location(id),
  to_location_id   uuid references location(id),
  unique (transfer_id, line_no)
);

create index if not exists ix_transfer_status on stock_transfer (tenant_id, status, created_at desc);
create index if not exists ix_transfer_line_transfer on stock_transfer_line (transfer_id);

-- ---------- retur pelanggan ----------
create table if not exists customer_return (
  id           uuid primary key default gen_random_uuid(),
  tenant_id    uuid not null references tenant(id) on delete cascade,
  site_id      uuid not null references site(id),
  return_no    text not null,
  customer_id  uuid references customer(id),
  order_id     uuid references sales_order(id),
  reason       text,
  status       doc_status not null default 'DRAFT',
  created_by   uuid references app_user(id),
  created_at   timestamptz not null default now(),
  received_at  timestamptz,
  unique (tenant_id, return_no)
);

create table if not exists customer_return_line (
  id           uuid primary key default gen_random_uuid(),
  return_id    uuid not null references customer_return(id) on delete cascade,
  line_no      integer not null,
  item_id      uuid not null references item(id),
  lot_id       uuid references lot(id),
  serial_id    uuid references serial(id),
  qty          numeric(18,4) not null check (qty > 0),
  uom_code     text not null references uom(code),
  condition    quality_status not null default 'GOOD',
  location_id  uuid references location(id),
  unique (return_id, line_no)
);

create index if not exists ix_return_status on customer_return (tenant_id, status, created_at desc);
create index if not exists ix_return_line_return on customer_return_line (return_id);

-- ---------- izin baru ----------
insert into permission (code, description, module) values
  ('transfer.execute', 'Membuat/mengirim/menerima transfer antar gudang', 'INVENTORY'),
  ('return.execute',   'Mencatat dan menerima retur pelanggan', 'INVENTORY')
on conflict (code) do nothing;

insert into role_permission (role_id, permission_code)
select r.id, p.code from role r
  join permission p on p.code in ('transfer.execute', 'return.execute')
 where r.code in ('ADMIN', 'SUPERVISOR')
on conflict do nothing;

insert into role_permission (role_id, permission_code)
select r.id, 'return.execute' from role r where r.code = 'RECEIVER'
on conflict do nothing;

-- ---------- nomor dokumen ----------
insert into number_sequence (tenant_id, doc_type, prefix, next_value)
select t.id, 'TRANSFER', 'TRF', 1 from tenant t
on conflict (tenant_id, doc_type) do nothing;

insert into number_sequence (tenant_id, doc_type, prefix, next_value)
select t.id, 'RETURN', 'RMA', 1 from tenant t
on conflict (tenant_id, doc_type) do nothing;

-- ---------- zona & lokasi transit per gudang ----------
insert into zone (site_id, code, name, purpose)
select s.id, 'TRANSIT', 'Area Transit', 'STAGING'
  from site s
on conflict (site_id, code) do nothing;

insert into location (site_id, zone_id, code, type, pick_order)
select s.id, z.id, 'TRANSIT-01', 'STAGING', 0
  from site s
  join zone z on z.site_id = s.id and z.code = 'TRANSIT'
on conflict (site_id, code) do nothing;

commit;
