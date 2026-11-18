# GudangOS — Model Data

Sumber kebenaran: `db/migrations/0001_core.sql`. Dokumen ini menjelaskan alasan desain, bukan menggantikan SQL.

---

## 1. Peta entitas inti

```mermaid
erDiagram
  TENANT ||--o{ SITE : punya
  SITE ||--o{ ZONE : punya
  ZONE ||--o{ LOCATION : berisi
  TENANT ||--o{ APP_USER : punya
  APP_USER }o--o{ ROLE : "user_role"
  ROLE }o--o{ PERMISSION : "role_permission"
  TENANT ||--o{ ITEM : punya
  ITEM ||--o{ ITEM_UOM : konversi
  ITEM ||--o{ ITEM_BARCODE : kode
  ITEM ||--o{ LOT : batch
  ITEM ||--o{ SERIAL : unit
  SERIAL }o--|| LOCATION : "berada di"
  ITEM ||--o{ INVENTORY_BALANCE : saldo
  LOCATION ||--o{ INVENTORY_BALANCE : menampung
  LOT ||--o{ INVENTORY_BALANCE : "batch mana"
  INVENTORY_BALANCE ||--o{ STOCK_LEDGER : "mutasi (append-only)"
  ASN ||--o{ ASN_LINE : isi
  RECEIPT ||--o{ RECEIPT_LINE : isi
  RECEIPT_LINE ||--o{ RECEIPT_SERIAL : scan
  SALES_ORDER ||--o{ ORDER_LINE : isi
  ORDER_LINE ||--o{ ALLOCATION : alokasi
  ALLOCATION }o--|| INVENTORY_BALANCE : sumber
  TASK }o--|| LOCATION : "from/to"
  CYCLE_COUNT ||--o{ CYCLE_COUNT_LINE : isi
  INVENTORY_ADJUSTMENT ||--o{ INVENTORY_ADJUSTMENT_LINE : isi
```

---

## 2. Prinsip model

### 2.1 Stok = saldo + ledger, bukan satu angka
- `inventory_balance` = saldo terkini per (site, lokasi, item, lot, serial, kualitas). Bisa di-query cepat.
- `stock_ledger` = riwayat mutasi append-only, setiap baris menyimpan `qty_delta` dan `qty_after`.
- Keduanya ditulis dalam satu transaksi DB oleh service inventory. Tidak ada modul lain yang boleh mengubah `inventory_balance` langsung.
- Ledger diproteksi trigger: UPDATE/DELETE ditolak.

### 2.2 Slot stok dengan dimensi opsional
Unique index memakai `coalesce` agar NULL tetap unik:

```
(site_id, location_id, item_id, coalesce(lot_id, uuid_nol), coalesce(serial_id, uuid_nol), quality)
```

Artinya item non-tracked punya satu baris per bin; item serial punya satu baris per unit. Tidak perlu tabel berbeda per tipe barang.

### 2.3 Kualitas barang sebagai dimensi, bukan status terpisah
`quality` = GOOD | HOLD | QUARANTINE | DAMAGED | SCRAP. Barang rusak tetap tercatat dengan qty, hanya tidak bisa dialokasikan (view `v_inventory_available` menyaring GOOD). Ini yang membuat shrinkage bisa dilaporkan, bukan disembunyikan.

### 2.4 Serial punya state machine
`IN_STOCK → ALLOCATED → PICKED → SHIPPED`, cabang `RETURNED / DAMAGED / SCRAPPED / LOST`.
`current_location_id` di tabel `serial` adalah cache untuk pencarian cepat; kebenaran tetap di `inventory_balance`.

### 2.5 Dokumen bernomor urut aman
`number_sequence (tenant_id, doc_type)` di-increment dengan `UPDATE ... RETURNING` di dalam transaksi, bukan `max()+1`.

### 2.6 Policy sebagai data
`putaway_policy`, `allocation_policy`, `labor_standard` menyimpan strategi + parameter JSONB. Kode hanya membaca policy dengan prioritas terendah yang kondisinya cocok.

---

## 3. Tabel penting & indeks kunci

| Tabel | Peran | Indeks penting |
|---|---|---|
| `inventory_balance` | saldo per slot | `ux_balance_slot` (upsert), `ix_balance_available` (partial, qty>reserved) |
| `stock_ledger` | mutasi append-only | `ux_ledger_idempotency` (client_txn_id), `ix_ledger_item_time` |
| `task` | antrean kerja | `ix_task_queue (site_id,status,task_type,priority)` |
| `serial` | unit unik | `unique (tenant_id, item_id, serial_no)`, `ix_serial_status` |
| `lot` | batch/expiry | `ix_lot_fefo (item_id, expiry_date)` |
| `allocation` | reservasi | `ix_allocation_balance` |
| `audit_log` | jejak audit | `ix_audit_entity`, `ix_audit_actor` |
| `outbox_event` | integrasi async | partial index `status='PENDING'` |

---

## 4. Invariant yang dijaga di service layer

1. `qty_reserved <= qty` (juga dijaga CHECK constraint).
2. Setiap perubahan saldo menulis tepat satu baris ledger, dan `ledger.qty_after` harus sama dengan saldo setelah perubahan.
3. Item `SERIAL`/`LOT_SERIAL`: satu baris balance maksimum qty 1 (constraint trigger).
4. Item `LOT`/`LOT_SERIAL`: tidak boleh ada balance tanpa `lot_id`.
5. Alokasi tidak boleh melebihi `qty_available`, dan satu `serial_id` hanya boleh punya satu alokasi aktif.
6. Adjustment yang diposting wajib punya `approved_by` berbeda dari `requested_by`.
7. Semua operasi yang mengubah stok wajib membawa `tenant_id`, `site_id`, `user_id`, dan (bila dari lapangan) `device_id` + `client_txn_id`.
8. Reservasi (`qty_reserved`) hanya boleh naik saat alokasi dan wajib turun saat picking; setelah seluruh order dikirim, total `qty_reserved` harus kembali 0.
9. `allocation.location_id` menyimpan bin asal saat dialokasikan. Setelah picking, barang fisik ada di lokasi staging — pengiriman **wajib** memakai lokasi staging (`getStagingLocation`), bukan `allocation.location_id`, kalau tidak stok akan dipotong dari bin yang sudah kosong.
10. Satu unit serial hanya boleh punya satu alokasi aktif (dijaga partial unique index `ux_allocation_active_serial`), sehingga status unit selalu bisa dipertanggungjawabkan: IN_STOCK → ALLOCATED → PICKED → SHIPPED.
11. `stock_ledger` harus selalu balance dengan `inventory_balance`: untuk setiap item, `sum(balance.qty)` = `sum(ledger.qty_delta)`. Jalankan query ini sebagai uji integritas harian.
