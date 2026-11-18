-- =============================================================================
-- GudangOS — Core WMS Schema (PostgreSQL 17)
-- Migration 0001_core
--
-- Konvensi:
--   * Semua tabel operasional tenant-scoped -> kolom tenant_id (multi-tenant siap RLS)
--   * Kuantitas numeric(18,4), uang/berat numeric(18,6)
--   * stock_ledger & audit_log = APPEND ONLY (diproteksi trigger)
--   * Tidak ada aturan bisnis hardcoded di aplikasi: strategi disimpan di tabel policy (JSONB)
--   * Semua dokumen punya nomor urut dari number_sequence (bukan max()+1)
-- =============================================================================

begin;

create extension if not exists pgcrypto;

-- ---------------------------------------------------------------------------
-- ENUM TYPES
-- ---------------------------------------------------------------------------
create type tracking_mode      as enum ('NONE','LOT','SERIAL','LOT_SERIAL');
create type quality_status     as enum ('GOOD','HOLD','QUARANTINE','DAMAGED','SCRAP');
create type movement_type      as enum ('RECEIPT','PUTAWAY','TRANSFER','PICK','SHIP','ADJUST','CYCLE_COUNT','RETURN','REPLENISH');
create type task_type          as enum ('UNLOAD','PUTAWAY','PICK','REPLENISH','TRANSFER','CYCLE_COUNT');
create type task_status        as enum ('OPEN','ASSIGNED','IN_PROGRESS','COMPLETED','CANCELLED','BLOCKED');
create type doc_status         as enum ('DRAFT','OPEN','IN_PROGRESS','PARTIAL','CLOSED','CANCELLED');
create type serial_status      as enum ('IN_STOCK','ALLOCATED','PICKED','SHIPPED','RETURNED','DAMAGED','SCRAPPED','LOST');
create type zone_purpose       as enum ('RECEIVING','STORAGE','PICKING','STAGING','QUARANTINE','DISPATCH','RETURN');
create type location_type      as enum ('BIN','SHELF','FLOOR','DOCK','STAGING');
create type hu_type            as enum ('PALLET','CARTON','TOTE','CONTAINER');
create type hu_status          as enum ('OPEN','CLOSED','IN_TRANSIT','CONSUMED');
create type putaway_strategy   as enum ('FIXED_BIN','NEAREST_EMPTY','ABC_ZONE','CONSOLIDATE','RANDOM');
create type allocation_strategy as enum ('FEFO','FIFO','LIFO','NEAREST_LOCATION','CONSOLIDATE');
create type user_status        as enum ('ACTIVE','SUSPENDED','DISABLED');
create type device_platform    as enum ('ANDROID','IOS','PWA','DESKTOP','RF_GUN');
create type count_type         as enum ('FULL','ZONE','BIN','ABC','SPOT');

-- ---------------------------------------------------------------------------
-- ORGANISASI & IDENTITAS
-- ---------------------------------------------------------------------------
create table tenant (
  id          uuid primary key default gen_random_uuid(),
  code        text not null unique,
  name        text not null,
  created_at  timestamptz not null default now()
);

create table site (
  id          uuid primary key default gen_random_uuid(),
  tenant_id   uuid not null references tenant(id) on delete cascade,
  code        text not null,
  name        text not null,
  address     text,
  timezone    text not null default 'Asia/Jakarta',
  is_active   boolean not null default true,
  created_at  timestamptz not null default now(),
  unique (tenant_id, code)
);

create table zone (
  id            uuid primary key default gen_random_uuid(),
  site_id       uuid not null references site(id) on delete cascade,
  code          text not null,
  name          text not null,
  purpose       zone_purpose not null default 'STORAGE',
  is_temp_controlled boolean not null default false,
  unique (site_id, code)
);

create table location (
  id           uuid primary key default gen_random_uuid(),
  site_id      uuid not null references site(id) on delete cascade,
  zone_id      uuid not null references zone(id),
  code         text not null,               -- label fisik: A-02-03-1
  type         location_type not null default 'BIN',
  aisle        text,
  rack         text,
  level        text,
  bin          text,
  pick_order   integer not null default 0,  -- urutan rute picking
  abc_class    char(1),                     -- A/B/C hasil slotting
  max_qty      numeric(18,4),
  max_weight   numeric(18,6),
  is_active    boolean not null default true,
  unique (site_id, code)
);

create table app_user (
  id             uuid primary key default gen_random_uuid(),
  tenant_id      uuid not null references tenant(id) on delete cascade,
  email          text not null,
  full_name      text not null,
  password_hash  text,
  status         user_status not null default 'ACTIVE',
  last_login_at  timestamptz,
  created_at     timestamptz not null default now(),
  unique (tenant_id, email)
);

create table role (
  id         uuid primary key default gen_random_uuid(),
  tenant_id  uuid not null references tenant(id) on delete cascade,
  code       text not null,
  name       text not null,
  unique (tenant_id, code)
);

create table permission (
  code         text primary key,           -- inventory.read, receipt.confirm, ...
  description  text not null
);

create table role_permission (
  role_id         uuid not null references role(id) on delete cascade,
  permission_code text not null references permission(code) on delete cascade,
  primary key (role_id, permission_code)
);

create table user_role (
  id      uuid primary key default gen_random_uuid(),
  user_id uuid not null references app_user(id) on delete cascade,
  role_id uuid not null references role(id) on delete cascade,
  site_id uuid references site(id) on delete cascade   -- null = semua site
);
create unique index ux_user_role on user_role (user_id, role_id, coalesce(site_id, '00000000-0000-0000-0000-000000000000'::uuid));


create table device (
  id           uuid primary key default gen_random_uuid(),
  tenant_id    uuid not null references tenant(id) on delete cascade,
  site_id      uuid not null references site(id) on delete cascade,
  user_id      uuid references app_user(id) on delete set null,
  device_code  text not null,
  platform     device_platform not null default 'PWA',
  last_seen_at timestamptz,
  is_active    boolean not null default true,
  unique (tenant_id, device_code)
);

-- ---------------------------------------------------------------------------
-- MASTER DATA BARANG
-- ---------------------------------------------------------------------------
create table uom (
  code  text primary key,
  name  text not null
);

create table item (
  id              uuid primary key default gen_random_uuid(),
  tenant_id       uuid not null references tenant(id) on delete cascade,
  sku             text not null,
  name            text not null,
  description     text,
  category        text,
  tracking_mode   tracking_mode not null default 'NONE',
  base_uom        text not null references uom(code),
  shelf_life_days integer,
  min_stock       numeric(18,4) not null default 0,
  max_stock       numeric(18,4),
  reorder_point   numeric(18,4),
  weight          numeric(18,6),
  volume          numeric(18,6),
  serial_prefix   text,
  is_active       boolean not null default true,
  attrs           jsonb not null default '{}'::jsonb,   -- extensibility tanpa ALTER TABLE
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now(),
  unique (tenant_id, sku)
);

create table item_uom (
  id        uuid primary key default gen_random_uuid(),
  item_id   uuid not null references item(id) on delete cascade,
  uom_code  text not null references uom(code),
  factor    numeric(18,6) not null check (factor > 0),   -- konversi ke base uom
  is_base   boolean not null default false,
  unique (item_id, uom_code)
);
create unique index ux_item_uom_base on item_uom (item_id) where is_base;

create table item_barcode (
  id         uuid primary key default gen_random_uuid(),
  item_id    uuid not null references item(id) on delete cascade,
  barcode    text not null,
  uom_code   text not null references uom(code),
  is_primary boolean not null default false,
  unique (item_id, barcode)
);
create index ix_item_barcode_lookup on item_barcode (barcode);

create table supplier (
  id         uuid primary key default gen_random_uuid(),
  tenant_id  uuid not null references tenant(id) on delete cascade,
  code       text not null,
  name       text not null,
  contact    jsonb not null default '{}'::jsonb,
  unique (tenant_id, code)
);

create table customer (
  id         uuid primary key default gen_random_uuid(),
  tenant_id  uuid not null references tenant(id) on delete cascade,
  code       text not null,
  name       text not null,
  contact    jsonb not null default '{}'::jsonb,
  unique (tenant_id, code)
);

create table carrier (
  id         uuid primary key default gen_random_uuid(),
  tenant_id  uuid not null references tenant(id) on delete cascade,
  code       text not null,
  name       text not null,
  unique (tenant_id, code)
);

create table lot (
  id           uuid primary key default gen_random_uuid(),
  tenant_id    uuid not null references tenant(id) on delete cascade,
  item_id      uuid not null references item(id) on delete cascade,
  lot_no       text not null,
  mfg_date     date,
  expiry_date  date,
  supplier_id  uuid references supplier(id),
  attrs        jsonb not null default '{}'::jsonb,
  unique (tenant_id, item_id, lot_no)
);
create index ix_lot_fefo on lot (item_id, expiry_date);

create table serial (
  id                 uuid primary key default gen_random_uuid(),
  tenant_id          uuid not null references tenant(id) on delete cascade,
  item_id            uuid not null references item(id) on delete cascade,
  lot_id             uuid references lot(id),
  serial_no          text not null,
  status             serial_status not null default 'IN_STOCK',
  current_location_id uuid references location(id),
  warranty_until     date,
  attrs              jsonb not null default '{}'::jsonb,
  created_at         timestamptz not null default now(),
  unique (tenant_id, item_id, serial_no)
);
create index ix_serial_status on serial (tenant_id, status);
create index ix_serial_lookup on serial (serial_no);

create table handling_unit (
  id            uuid primary key default gen_random_uuid(),
  tenant_id     uuid not null references tenant(id) on delete cascade,
  site_id       uuid not null references site(id) on delete cascade,
  lpn           text not null,                 -- license plate number / ID palet
  type          hu_type not null default 'PALLET',
  location_id   uuid references location(id),
  parent_hu_id  uuid references handling_unit(id),
  status        hu_status not null default 'OPEN',
  unique (tenant_id, site_id, lpn)
);

create table hu_content (
  id          uuid primary key default gen_random_uuid(),
  hu_id       uuid not null references handling_unit(id) on delete cascade,
  item_id     uuid not null references item(id),
  lot_id      uuid references lot(id),
  serial_id   uuid references serial(id),
  qty         numeric(18,4) not null check (qty > 0),
  uom_code    text not null references uom(code)
);

-- ---------------------------------------------------------------------------
-- INVENTORY (sumber kebenaran stok = inventory_balance + stock_ledger)
-- ---------------------------------------------------------------------------
create table inventory_balance (
  id            uuid primary key default gen_random_uuid(),
  tenant_id     uuid not null references tenant(id) on delete cascade,
  site_id       uuid not null references site(id) on delete cascade,
  location_id   uuid not null references location(id),
  item_id       uuid not null references item(id),
  lot_id        uuid references lot(id),
  serial_id     uuid references serial(id),
  quality       quality_status not null default 'GOOD',
  qty           numeric(18,4) not null default 0 check (qty >= 0),
  qty_reserved  numeric(18,4) not null default 0 check (qty_reserved >= 0),
  updated_at    timestamptz not null default now(),
  constraint ck_reserved_le_qty check (qty_reserved <= qty)
);
create unique index ux_balance_slot on inventory_balance (
  site_id, location_id, item_id,
  coalesce(lot_id, '00000000-0000-0000-0000-000000000000'::uuid),
  coalesce(serial_id, '00000000-0000-0000-0000-000000000000'::uuid),
  quality
);
create index ix_balance_item on inventory_balance (tenant_id, item_id);
create index ix_balance_available on inventory_balance (site_id, item_id) where qty > qty_reserved;

create table stock_ledger (
  id            bigserial primary key,
  tenant_id     uuid not null references tenant(id),
  site_id       uuid not null references site(id),
  item_id       uuid not null references item(id),
  location_id   uuid not null references location(id),
  lot_id        uuid references lot(id),
  serial_id     uuid references serial(id),
  quality       quality_status not null default 'GOOD',
  movement_type movement_type not null,
  qty_delta     numeric(18,4) not null,
  qty_after     numeric(18,4) not null,
  uom_code      text not null references uom(code),
  ref_type      text,                -- 'RECEIPT','ORDER','ADJUSTMENT','CYCLE_COUNT'
  ref_id        uuid,
  user_id       uuid references app_user(id),
  device_id     uuid references device(id),
  client_txn_id text,                -- idempotency dari device (offline sync)
  occurred_at   timestamptz not null default now(),
  note          text
);
create unique index ux_ledger_idempotency on stock_ledger (client_txn_id) where client_txn_id is not null;
create index ix_ledger_item_time on stock_ledger (tenant_id, item_id, occurred_at desc);
create index ix_ledger_ref on stock_ledger (ref_type, ref_id);

-- ---------------------------------------------------------------------------
-- POLICY / ATURAN (config driven — bukan hardcode)
-- ---------------------------------------------------------------------------
create table putaway_policy (
  id              uuid primary key default gen_random_uuid(),
  tenant_id       uuid not null references tenant(id) on delete cascade,
  site_id         uuid not null references site(id) on delete cascade,
  name            text not null,
  priority        integer not null default 100,       -- makin kecil makin diprioritaskan
  strategy        putaway_strategy not null,
  target_zone_id  uuid references zone(id),
  conditions      jsonb not null default '{}'::jsonb, -- {"category":["SPAREPART"],"abc":"A"}
  is_active       boolean not null default true
);
create index ix_putaway_policy_lookup on putaway_policy (site_id, is_active, priority);

create table allocation_policy (
  id          uuid primary key default gen_random_uuid(),
  tenant_id   uuid not null references tenant(id) on delete cascade,
  site_id     uuid not null references site(id) on delete cascade,
  name        text not null,
  priority    integer not null default 100,
  strategy    allocation_strategy not null,
  conditions  jsonb not null default '{}'::jsonb,     -- {"channel":"RETAIL","priority":"HIGH"}
  is_active   boolean not null default true
);
create index ix_alloc_policy_lookup on allocation_policy (site_id, is_active, priority);

create table labor_standard (
  id              uuid primary key default gen_random_uuid(),
  tenant_id       uuid not null references tenant(id) on delete cascade,
  task_type       task_type not null,
  seconds_per_unit numeric(10,2) not null default 30,
  unique (tenant_id, task_type)
);

-- ---------------------------------------------------------------------------
-- NUMBERING DOKUMEN (aman untuk konkurensi)
-- ---------------------------------------------------------------------------
create table number_sequence (
  tenant_id  uuid not null references tenant(id) on delete cascade,
  doc_type   text not null,
  prefix     text not null,
  next_value bigint not null default 1,
  primary key (tenant_id, doc_type)
);

-- ---------------------------------------------------------------------------
-- INBOUND
-- ---------------------------------------------------------------------------
create table asn (
  id           uuid primary key default gen_random_uuid(),
  tenant_id    uuid not null references tenant(id) on delete cascade,
  site_id      uuid not null references site(id) on delete cascade,
  asn_no       text not null,
  supplier_id  uuid references supplier(id),
  po_no        text,
  eta          timestamptz,
  status       doc_status not null default 'OPEN',
  created_at   timestamptz not null default now(),
  unique (tenant_id, asn_no)
);

create table asn_line (
  id           uuid primary key default gen_random_uuid(),
  asn_id       uuid not null references asn(id) on delete cascade,
  line_no      integer not null,
  item_id      uuid not null references item(id),
  qty_expected numeric(18,4) not null check (qty_expected > 0),
  uom_code     text not null references uom(code),
  lot_no       text,
  expiry_date  date,
  unique (asn_id, line_no)
);

create table receipt (
  id               uuid primary key default gen_random_uuid(),
  tenant_id        uuid not null references tenant(id) on delete cascade,
  site_id          uuid not null references site(id) on delete cascade,
  receipt_no       text not null,
  asn_id           uuid references asn(id),
  supplier_id      uuid references supplier(id),
  dock_location_id uuid references location(id),
  status           doc_status not null default 'OPEN',
  received_by      uuid references app_user(id),
  received_at      timestamptz,
  unique (tenant_id, receipt_no)
);

create table receipt_line (
  id             uuid primary key default gen_random_uuid(),
  receipt_id     uuid not null references receipt(id) on delete cascade,
  line_no        integer not null,
  item_id        uuid not null references item(id),
  qty_received   numeric(18,4) not null default 0,
  qty_rejected   numeric(18,4) not null default 0,
  uom_code       text not null references uom(code),
  lot_id         uuid references lot(id),
  staging_location_id uuid references location(id),
  note           text,
  unique (receipt_id, line_no)
);

create table receipt_serial (
  id              uuid primary key default gen_random_uuid(),
  receipt_line_id uuid not null references receipt_line(id) on delete cascade,
  serial_id       uuid not null references serial(id) on delete cascade,
  unique (receipt_line_id, serial_id)
);

-- ---------------------------------------------------------------------------
-- OUTBOUND
-- ---------------------------------------------------------------------------
create table sales_order (
  id                  uuid primary key default gen_random_uuid(),
  tenant_id           uuid not null references tenant(id) on delete cascade,
  site_id             uuid not null references site(id) on delete cascade,
  order_no            text not null,
  customer_id         uuid references customer(id),
  channel             text,                       -- RETAIL / B2B / MARKETPLACE
  priority            integer not null default 100,
  status              doc_status not null default 'OPEN',
  requested_ship_date date,
  carrier_id          uuid references carrier(id),
  created_at          timestamptz not null default now(),
  unique (tenant_id, order_no)
);
create index ix_order_open on sales_order (site_id, status, priority);

create table order_line (
  id            uuid primary key default gen_random_uuid(),
  order_id      uuid not null references sales_order(id) on delete cascade,
  line_no       integer not null,
  item_id       uuid not null references item(id),
  qty_ordered   numeric(18,4) not null check (qty_ordered > 0),
  qty_allocated numeric(18,4) not null default 0,
  qty_picked    numeric(18,4) not null default 0,
  qty_shipped   numeric(18,4) not null default 0,
  uom_code      text not null references uom(code),
  unique (order_id, line_no)
);

create table allocation (
  id                   uuid primary key default gen_random_uuid(),
  order_line_id        uuid not null references order_line(id) on delete cascade,
  inventory_balance_id uuid not null references inventory_balance(id),
  item_id              uuid not null references item(id),
  location_id          uuid not null references location(id),
  lot_id               uuid references lot(id),
  serial_id            uuid references serial(id),
  qty                  numeric(18,4) not null check (qty > 0),
  status               text not null default 'ALLOCATED',   -- ALLOCATED/PICKED/CANCELLED
  allocated_at         timestamptz not null default now()
);
create index ix_allocation_balance on allocation (inventory_balance_id);

create table shipment (
  id          uuid primary key default gen_random_uuid(),
  tenant_id   uuid not null references tenant(id) on delete cascade,
  site_id     uuid not null references site(id) on delete cascade,
  shipment_no text not null,
  carrier_id  uuid references carrier(id),
  status      doc_status not null default 'OPEN',
  tracking_no text,
  packed_at   timestamptz,
  shipped_at  timestamptz,
  manifest    jsonb not null default '{}'::jsonb,
  unique (tenant_id, shipment_no)
);

create table shipment_line (
  id            uuid primary key default gen_random_uuid(),
  shipment_id   uuid not null references shipment(id) on delete cascade,
  order_line_id uuid references order_line(id),
  item_id       uuid not null references item(id),
  lot_id        uuid references lot(id),
  serial_id     uuid references serial(id),
  qty           numeric(18,4) not null check (qty > 0),
  uom_code      text not null references uom(code)
);

-- ---------------------------------------------------------------------------
-- TASK ENGINE (antrean kerja operator — dipakai semua modul)
-- ---------------------------------------------------------------------------
create table task (
  id               uuid primary key default gen_random_uuid(),
  tenant_id        uuid not null references tenant(id) on delete cascade,
  site_id          uuid not null references site(id) on delete cascade,
  task_type        task_type not null,
  status           task_status not null default 'OPEN',
  priority         integer not null default 100,
  assignee_id      uuid references app_user(id),
  device_id        uuid references device(id),
  ref_type         text,
  ref_id           uuid,
  from_location_id uuid references location(id),
  to_location_id   uuid references location(id),
  item_id          uuid references item(id),
  lot_id           uuid references lot(id),
  serial_id        uuid references serial(id),
  qty              numeric(18,4),
  uom_code         text references uom(code),
  seq              integer,                      -- urutan rute dalam wave
  note             text,
  created_at       timestamptz not null default now(),
  assigned_at      timestamptz,
  started_at       timestamptz,
  completed_at     timestamptz,
  minutes_actual   numeric(10,2) generated always as (
    case when started_at is not null and completed_at is not null
         then round(extract(epoch from (completed_at - started_at))::numeric / 60.0, 2)
         else null end) stored
);
create index ix_task_queue on task (site_id, status, task_type, priority);
create index ix_task_assignee on task (assignee_id, status);

-- ---------------------------------------------------------------------------
-- CYCLE COUNT & ADJUSTMENT
-- ---------------------------------------------------------------------------
create table cycle_count (
  id             uuid primary key default gen_random_uuid(),
  tenant_id      uuid not null references tenant(id) on delete cascade,
  site_id        uuid not null references site(id) on delete cascade,
  count_no       text not null,
  type           count_type not null default 'ZONE',
  status         doc_status not null default 'OPEN',
  scheduled_date date,
  started_at     timestamptz,
  closed_at      timestamptz,
  created_by     uuid references app_user(id),
  unique (tenant_id, count_no)
);

create table cycle_count_line (
  id           uuid primary key default gen_random_uuid(),
  count_id     uuid not null references cycle_count(id) on delete cascade,
  location_id  uuid not null references location(id),
  item_id      uuid not null references item(id),
  lot_id       uuid references lot(id),
  serial_id    uuid references serial(id),
  system_qty   numeric(18,4) not null default 0,
  counted_qty  numeric(18,4),
  variance     numeric(18,4) generated always as (coalesce(counted_qty,0) - system_qty) stored,
  counted_by   uuid references app_user(id),
  counted_at   timestamptz,
  status       text not null default 'PENDING'    -- PENDING/COUNTED/APPROVED/POSTED
);
create index ix_cc_line_count on cycle_count_line (count_id, status);

create table inventory_adjustment (
  id           uuid primary key default gen_random_uuid(),
  tenant_id    uuid not null references tenant(id) on delete cascade,
  site_id      uuid not null references site(id) on delete cascade,
  adj_no       text not null,
  reason_code  text not null,
  note         text,
  status       text not null default 'PENDING',  -- PENDING/APPROVED/REJECTED/POSTED
  requested_by uuid references app_user(id),
  approved_by  uuid references app_user(id),
  approved_at  timestamptz,
  created_at   timestamptz not null default now(),
  unique (tenant_id, adj_no)
);

create table inventory_adjustment_line (
  id            uuid primary key default gen_random_uuid(),
  adjustment_id uuid not null references inventory_adjustment(id) on delete cascade,
  location_id   uuid not null references location(id),
  item_id       uuid not null references item(id),
  lot_id        uuid references lot(id),
  serial_id     uuid references serial(id),
  quality       quality_status not null default 'GOOD',
  qty_delta     numeric(18,4) not null,
  uom_code      text not null references uom(code)
);

-- ---------------------------------------------------------------------------
-- AUDIT, EVENT OUTBOX, SYNC
-- ---------------------------------------------------------------------------
create table audit_log (
  id             bigserial primary key,
  tenant_id      uuid not null,
  actor_user_id  uuid,
  actor_device_id uuid,
  action         text not null,      -- receipt.confirm, item.update, adjustment.approve
  entity_type    text not null,
  entity_id      text,
  before_data    jsonb,
  after_data     jsonb,
  ip_address     inet,
  created_at     timestamptz not null default now()
);
create index ix_audit_entity on audit_log (entity_type, entity_id, created_at desc);
create index ix_audit_actor on audit_log (tenant_id, actor_user_id, created_at desc);

create table outbox_event (
  id             bigserial primary key,
  tenant_id      uuid not null,
  event_type     text not null,
  aggregate_type text not null,
  aggregate_id   text,
  payload        jsonb not null,
  status         text not null default 'PENDING',   -- PENDING/SENT/FAILED
  attempts       integer not null default 0,
  occurred_at    timestamptz not null default now(),
  processed_at   timestamptz
);
create index ix_outbox_pending on outbox_event (status, occurred_at) where status = 'PENDING';

create table sync_batch (
  id            uuid primary key default gen_random_uuid(),
  tenant_id     uuid not null,
  device_id     uuid references device(id),
  batch_uuid    text not null,
  item_count    integer not null default 0,
  status        text not null default 'RECEIVED',   -- RECEIVED/APPLIED/REJECTED
  error_detail  jsonb,
  received_at   timestamptz not null default now(),
  applied_at    timestamptz,
  unique (tenant_id, batch_uuid)
);

-- ---------------------------------------------------------------------------
-- TRIGGER: updated_at
-- ---------------------------------------------------------------------------
create or replace function fn_touch_updated_at() returns trigger language plpgsql as $$
begin
  new.updated_at = now();
  return new;
end $$;

create trigger trg_item_touch before update on item
  for each row execute function fn_touch_updated_at();
create trigger trg_balance_touch before update on inventory_balance
  for each row execute function fn_touch_updated_at();

-- ---------------------------------------------------------------------------
-- TRIGGER: append-only guard (audit & ledger tidak bisa diubah/dihapus)
-- ---------------------------------------------------------------------------
create or replace function fn_block_mutation() returns trigger language plpgsql as $$
begin
  raise exception 'Tabel % bersifat append-only: % ditolak', tg_table_name, tg_op;
end $$;

create trigger trg_audit_immutable before update or delete on audit_log
  for each row execute function fn_block_mutation();
create trigger trg_ledger_immutable before update or delete on stock_ledger
  for each row execute function fn_block_mutation();

-- ---------------------------------------------------------------------------
-- VIEW: stok tersedia per item/site (dasar engine alokasi)
-- ---------------------------------------------------------------------------
create view v_inventory_available as
select b.tenant_id, b.site_id, b.item_id, b.location_id, b.lot_id, b.serial_id, b.quality,
       b.qty, b.qty_reserved, (b.qty - b.qty_reserved) as qty_available,
       l.expiry_date, loc.pick_order, i.tracking_mode
from inventory_balance b
join item i on i.id = b.item_id
join location loc on loc.id = b.location_id
left join lot l on l.id = b.lot_id
where (b.qty - b.qty_reserved) > 0;

commit;
