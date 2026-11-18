# GudangOS

Warehouse Management System untuk gudang barang bernilai tinggi (elektronik, spare part) — model data universal (NONE / LOT / SERIAL / LOT_SERIAL), stok berbasis ledger append-only, aturan putaway/alokasi sebagai data, dan API-first.

Status: **fase 0 selesai** — skema DB tervalidasi, API inti berjalan, alur inbound end-to-end teruji.

---

## Isi repo

```
gudangos/
├─ db/
│  ├─ migrations/0001_core.sql     skema inti (45 tabel, enum, trigger, view)
│  ├─ migrations/0002_seed.sql     master dasar + data demo + policy contoh
│  └─ tests/smoke_constraints.sql  uji constraint & append-only
├─ apps/api/                        API Node.js + TypeScript (tanpa build step)
│  ├─ src/db.ts                     pool, transaksi, numbering dokumen
│  ├─ src/auth.ts                   scrypt + JWT HS256
│  ├─ src/http.ts                   auth context, RBAC, error mapping
│  └─ src/modules/                  identity, sites, items, inventory, receipts, tasks
├─ docs/
│  ├─ 01-blueprint.md               positioning, modul, alur, UX, roadmap
│  └─ 02-data-model.md              ERD & invariant data
└─ .local/                          PostgreSQL portable + log (tidak di-commit)
```

---

## Menjalankan (Windows, tanpa admin, tanpa Docker)

PostgreSQL 17 portable sudah diekstrak ke `.local/pgsql`, data di `.local/pgdata`, port **55432**.

```bash
# 1. start database
.local/pgsql/bin/postgres -D .local/pgdata -p 55432

# 2. siapkan database + seed (sekali saja / saat reset)
bash scripts/db-reset.sh

# 3. buat akun admin
cd apps/api && node scripts/seed-admin.mjs
#    -> admin@gudangos.local / Admin#12345

# 4. jalankan API
cd apps/api && npm install && node --env-file=.env src/server.ts
#    -> http://127.0.0.1:8080

# 5. uji alur inbound end-to-end
cd apps/api && node scripts/smoke-flow.mjs
```

---

## Endpoint yang sudah berjalan

| Method | Path | Keterangan |
|---|---|---|
| GET | `/health` | status API + DB |
| POST | `/api/v1/auth/login` | email + password → JWT (8 jam) |
| GET | `/api/v1/me` | profil + daftar permission efektif |
| GET | `/api/v1/sites` | daftar gudang |
| GET | `/api/v1/locations` | daftar bin + qty on hand |
| GET/POST | `/api/v1/items` | master barang (serial/lot/none) |
| GET | `/api/v1/inventory/available` | stok tersedia per SKU |
| GET | `/api/v1/inventory/slots` | stok per bin/lot/serial |
| GET | `/api/v1/inventory/ledger` | riwayat mutasi (audit trail) |
| GET | `/api/v1/inventory/kpi` | KPI stok & produktivitas task |
| GET/POST | `/api/v1/receipts` | dokumen penerimaan |
| POST | `/api/v1/receipts/:id/confirm` | posting stok + task putaway otomatis |
| GET | `/api/v1/tasks` | antrean kerja operator |
| POST | `/api/v1/tasks/:id/claim` | ambil tugas (anti-rebutan) |
| POST | `/api/v1/tasks/:id/complete` | selesaikan tugas + pindah stok |

Autentikasi: header `Authorization: Bearer <token>`. Otorisasi berbasis **permission**, bukan nama role.

---

## Yang sudah terbukti (bukan klaim)

- 45 tabel + enum + index + trigger dibuat bersih oleh migrasi.
- Constraint berjalan: saldo ganda per slot ditolak, `qty_reserved <= qty` ditolak, `client_txn_id` ganda ditolak.
- `audit_log` dan `stock_ledger` menolak UPDATE/DELETE (append-only).
- Alur nyata: penerimaan 2 unit laptop (serial) + 50 bearing → putaway otomatis ke dua zona berbeda sesuai `putaway_policy` → task diselesaikan → stok, posisi serial, dan 9 baris ledger konsisten.
- Pengiriman ulang task yang sudah selesai ditolak (`409 invalid_state`) dan stok tidak bertambah.

---

## Catatan desain

- **Satu tabel stok untuk semua tipe barang.** `inventory_balance` memakai `lot_id`/`serial_id` nullable + unique index `coalesce`, jadi item non-tracked, lot, serial, dan lot+serial memakai struktur sama.
- **Ledger tidak bisa diubah.** Koreksi dilakukan dengan mutasi baru, bukan edit — inilah yang membuat angka stok bisa diaudit.
- **Aturan sebagai data.** `putaway_policy`/`allocation_policy` menyimpan strategi + kondisi JSONB; menambah aturan tidak perlu deploy ulang.
- **Idempotensi sejak awal.** `client_txn_id` unik di ledger dan `sync_batch` disiapkan untuk mode offline lapangan.

---

## Langkah berikutnya (fase 1)

1. Outbound: order → alokasi FEFO → wave → picking → shipment.
2. Cycle count + approval adjustment (pemisahan pembuat & penyetuju).
3. PWA operator scan-first + antrean offline (IndexedDB) + `POST /sync/batch`.
4. Dashboard supervisor (akurasi stok, dock-to-stock, produktivitas per operator).
