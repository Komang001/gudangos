# GudangOS — Blueprint Produk (WMS)

Versi 0.1 · dokumen kerja internal · sumber kebenaran skema ada di `db/migrations/`

---

## 1. Positioning

**GudangOS** = Warehouse Operating System untuk gudang barang bernilai tinggi (elektronik, spare part, alat kesehatan), dengan kemampuan setara WMS enterprise (audit trail, multi-site, serial/lot traceability, task engine, API-first) tetapi pengalaman pengguna setingkat aplikasi konsumen: operator baru produktif dalam 30 menit, semua aksi berbasis scan, dan tetap jalan saat internet gudang mati.

Kalimat jual (one-liner):

> "WMS yang dipakai operator tanpa pelatihan berhari-hari, tapi jejak auditnya lolos due diligence."

Tiga pilar diferensiasi:

1. **Scan-first & exception-first** — operator tidak mengetik, tidak mencari menu. Sistem menyuruh "ambil 1 unit serial X di bin P-3", operator scan, selesai.
2. **Traceability penuh** — setiap unit serial punya riwayat: terima dari siapa, simpan di mana, keluar ke siapa, kapan. Ini yang dicari gudang elektronik/spare part.
3. **Offline-first** — transaksi tetap tercatat saat jaringan putus, tersinkron saat kembali, idempoten (tidak dobel).

---

## 2. Model data universal (jawaban "serial tapi sebaiknya universal")

Jangan buat dua aplikasi. Buat **satu tabel `item` dengan `tracking_mode`**:

| tracking_mode | Perilaku sistem | Contoh |
|---|---|---|
| `NONE` | qty saja | baut, bearing, ATK |
| `LOT` | qty per lot + expiry, FEFO | oli, bahan kimia, consumable |
| `SERIAL` | 1 baris stok = 1 unit fisik unik | laptop, HP, mesin |
| `LOT_SERIAL` | unit unik + batch/expiry | alat kesehatan, baterai |

Konsekuensi desain (sudah diterapkan di skema):

- `inventory_balance` punya `lot_id` dan `serial_id` nullable, dengan unique index yang memperlakukan "kosong" sebagai nilai tetap (`coalesce(..., uuid nol)`). Jadi satu tabel stok melayani keempat mode.
- `serial` punya status machine sendiri (`IN_STOCK → ALLOCATED → PICKED → SHIPPED → RETURNED/DAMAGED/SCRAPPED/LOST`), sehingga barang yang hilang/rusak tidak dihapus, tapi berpindah status dengan jejak.
- Aturan "qty wajib 1 untuk item SERIAL" ditegakkan di service layer + constraint trigger, bukan di UI.
- Perilaku lain (apakah wajib expiry, apakah wajib scan serial saat picking) dibaca dari `tracking_mode` + `attrs jsonb`, sehingga menambah mode baru tidak perlu ALTER TABLE.

---

## 3. Batas modul (bounded context)

Monolit modular, 8 modul. Setiap modul punya tabel sendiri dan hanya boleh menyentuh tabel modul lain lewat service/event.

| Modul | Tanggung jawab | Tabel inti |
|---|---|---|
| Identity | tenant, site, user, role, permission, device binding | `app_user`, `role`, `permission`, `user_role`, `device` |
| Master Data | item, UoM & konversi, barcode, supplier/customer/carrier | `item`, `item_uom`, `item_barcode`, `lot`, `serial` |
| Inventory | saldo stok, ledger append-only, transfer, adjustment | `inventory_balance`, `stock_ledger`, `inventory_adjustment*` |
| Inbound | ASN, penerimaan, QC, pembuatan task putaway | `asn*`, `receipt*`, `putaway_policy` |
| Outbound | order, alokasi, wave, picking, packing, shipment | `sales_order`, `order_line`, `allocation`, `shipment*`, `allocation_policy` |
| Tasking | antrean kerja operator, assignment, pengukuran waktu | `task`, `labor_standard` |
| Counting | cycle count, blind count, variance, approval | `cycle_count*` |
| Platform | audit, event outbox, sync batch, numbering, reporting | `audit_log`, `outbox_event`, `sync_batch`, `number_sequence` |

---

## 4. Alur operasional & state machine

### 4.1 Inbound
```
ASN (OPEN) → Receipt dibuat (OPEN) → Unloading (task UNLOAD)
→ Scan item/serial per baris (IN_PROGRESS) → QC: GOOD | HOLD | QUARANTINE
→ Receipt PARTIAL/CLOSED → task PUTAWAY dibuat otomatis per baris
→ Operator scan bin tujuan → balance + ledger + serial.location update → task COMPLETED
```
Aturan:
- Selisih qty vs ASN di atas toleransi → receipt berhenti di `PARTIAL`, butuh approval supervisor.
- Barang `HOLD`/`QUARANTINE` masuk lokasi zona QAR, tidak bisa dialokasikan.
- Serial duplikat (sudah pernah diterima) → ditolak saat scan, bukan saat posting.

### 4.2 Storage
- **Replenishment**: saldo bin picking < `min_stock` → task REPLENISH dari bin storage.
- **Slotting**: hitung ABC dari frekuensi picking 30 hari → update `location.abc_class` + `pick_order`.
- **Transfer**: pindah bin/lokasi dengan alasan; selalu menghasilkan dua baris ledger.

### 4.3 Outbound
```
Order (OPEN) → Allocate (FEFO/nearest, sesuai allocation_policy)
→ qty_reserved naik, serial → ALLOCATED
→ Wave: kelompokkan task per zona & carrier, isi task.seq untuk rute
→ Picking: scan bin → scan serial → task COMPLETED → serial PICKED
→ Packing: verifikasi jumlah, dimensi/berat, cetak label
→ Shipment: manifest, handover kurir → ledger SHIP, serial SHIPPED, order CLOSED
```
Aturan:
- Alokasi parsial diperbolehkan; order tetap `PARTIAL` sampai semua baris terpenuhi atau di-backorder.
- Satu unit serial tidak boleh masuk dua order (dijaga unique di level `allocation.serial_id` + status).
- Short pick → task `BLOCKED` + exception, bukan silent.

### 4.4 Counting
- Blind count (operator tidak melihat system_qty) → variance dihitung generated column.
- Variance di atas ambang → `inventory_adjustment` PENDING, wajib approval berbeda orang (segregation of duties).
- Posting adjustment menulis ledger `ADJUST`, balance ikut berubah, audit_log tercatat, event outbox keluar.

---

## 5. Mesin aturan (policy, bukan hardcode)

Ini pembeda utama dari aplikasi "cangkang". Empat mesin, semuanya membaca konfigurasi dari DB:

1. **Putaway engine** — `putaway_policy` (priority + strategy + conditions JSONB + target_zone).
   Contoh nyata yang sudah di-seed: fast mover → zona picking; barang > Rp1 jt → rak storage.
2. **Allocation engine** — `allocation_policy` (FEFO/FIFO/nearest/consolidate + conditions).
   Query dasar tersedia di view `v_inventory_available` (qty_available, expiry, pick_order).
3. **Task engine** — prioritas = bobot (urgensi order, zona, SLA) − beban assignee; penugasan mempertimbangkan `device` dan lokasi terdekat.
4. **Exception engine** — setiap penyimpangan punya `reason_code`, tercatat di ledger/audit, dan menaikkan exception queue supervisor.

Aturan penting: **menambah strategi baru = tambah nilai enum + satu handler; mengubah parameter = edit baris policy di DB (tanpa deploy).**

---

## 6. UX untuk pengguna baru

| Prinsip | Implementasi konkret |
|---|---|
| 3 tap | Login → beranda "Tugas saya" → layar tugas. Tidak ada navigasi menu untuk operator. |
| Scan-first | Kamera/Bluetooth scanner. Tombol input manual hanya muncul setelah 2 scan gagal. |
| Satu tugas satu layar | Elemen raksasa: lokasi, item, qty, tombol konfirmasi. Warna status, bukan teks panjang. |
| Exception terpandu | Tombol "Ada masalah" → pilihan: barang tidak ada / rusak / qty beda / bin salah. Bukan error merah. |
| Offline banner jelas | "Offline — 12 transaksi menunggu kirim" dengan tombol sinkron manual. |
| Training mode | Tenant/site `DEMO` + data dummy, semua aksi tidak menyentuh stok nyata. |
| Bahasa | Label Indonesia default, istilah gudang yang lazim (terima, taruh, ambil, hitung). |

Target metrik adopsi: operator baru menyelesaikan penerimaan pertama < 5 menit tanpa pendampingan.

---

## 7. Perangkat campuran

| Perangkat | Peran | Catatan teknis |
|---|---|---|
| HP Android (BYOD) | operator receiving/picking | PWA installable, kamera untuk barcode, cache IndexedDB |
| RF gun (Zebra/Honeywell) | operator shift penuh | Web app yang sama; scanner bertindak sebagai keyboard wedge |
| Desktop/laptop | supervisor, admin | dashboard, approval, cetak dokumen |
| Printer label | cetak barcode bin & label barang | ZPL/TSPL via agent lokal (fase 2) |

Satu basis kode PWA responsif; tidak ada aplikasi native terpisah di fase 1.

---

## 8. Non-fungsional

- **Audit**: `audit_log` append-only, diproteksi trigger (update/delete ditolak). Wajib: siapa, kapan, device, sebelum/sesudah.
- **RBAC**: cek `permission`, bukan nama role. Approval matrix: pembuat ≠ penyetuju untuk adjustment/void.
- **Multi-tenant**: `tenant_id` di semua tabel; siap PostgreSQL RLS (kebijakan per tenant).
- **API-first**: semua aksi UI tersedia di REST `/api/v1`, dengan OpenAPI sebagai kontrak.
- **Idempotensi**: `client_txn_id` unik di `stock_ledger` + `sync_batch.batch_uuid` → kirim ulang aman.
- **Performa**: target scan→konfirmasi < 300 ms (p95); semua query stok memakai index `ix_balance_available`.
- **Ketersediaan**: 99.9% jam operasional; offline mode membuat gudang tetap jalan saat internet mati.
- **Keamanan**: JWT access pendek + refresh, password argon2/bcrypt, device binding, TLS wajib, rahasia di env.

---

## 9. Arsitektur teknis

```
[PWA React (operator & supervisor)]
      │  REST /api/v1 + IndexedDB outbox
      ▼
[API Node.js + TypeScript (Fastify/Nest, modular monolith)]
  ├─ auth/rbac      ├─ inbound      ├─ outbound
  ├─ master-data    ├─ inventory    ├─ tasking
  ├─ counting       ├─ reporting    └─ sync
      │  Drizzle ORM / SQL murni
      ▼
[PostgreSQL 17]  ← ledger append-only, outbox event
      │
      └─ worker: outbox dispatcher, replenishment scheduler, slotting ABC
```

Keputusan:
- **PostgreSQL**, bukan MySQL/SQLite: butuh JSONB, partial unique index, RLS, dan constraint kuat.
- **Modular monolith**: cepat dirilis, transaksi konsisten, bisa dipecah jadi service nanti lewat outbox.
- **SQL sebagai sumber kebenaran**: migrasi berupa file `.sql`, ORM hanya untuk query & tipe.
- **Outbox pattern**: integrasi ERP/marketplace tidak boleh memblokir transaksi gudang.

---

## 10. Protokol offline sync

1. Klien menyimpan transaksi ke `outbox` lokal (IndexedDB) dengan `client_txn_id` (uuid v4).
2. Kirim batch: `POST /api/v1/sync/batch` berisi `batch_uuid` + daftar operasi terurut.
3. Server memproses dalam satu transaksi DB, mencatat `sync_batch` (unique `batch_uuid`).
4. Bila batch sudah pernah diterima → kembalikan hasil lama (200), bukan proses ulang.
5. Bila satu operasi gagal → batch `REJECTED` dengan `error_detail` per operasi; klien menampilkan perbaikan, bukan membuang data.
6. Konflik (stok sudah berubah) diselesaikan aturan: transaksi lapangan menang untuk qty fisik, tetapi variance dicatat sebagai exception untuk ditinjau supervisor.

---

## 11. Roadmap & definisi selesai

| Fase | Isi | Definisi selesai |
|---|---|---|
| 0. Fondasi (sekarang) | Skema DB, kontrak API, auth/RBAC, CI, seed demo | `migrate` jalan bersih; login & CRUD master data teruji; OpenAPI valid |
| 1. Core WMS | Inbound penuh, inventory, outbound dasar, task, cycle count, audit | Skenario 1 penerimaan + 1 order + 1 hitung selesai end-to-end lewat API & UI |
| 2. Enterprise | Multi-site, lot/FEFO, wave & interleaving, labor dashboard, replenishment | 2 site aktif, akurasi stok terukur, dashboard produktivitas |
| 3. Integrasi & skala | ERP/marketplace, SSO, label printing, analitik, billing 3PL | Integrasi ERP uji sandbox lolos, SLA terukur |

---

## 12. Anti-pattern yang harus dihindari

1. Menyimpan stok sebagai satu kolom `qty` di tabel item (tidak bisa audit, tidak bisa multi-bin).
2. Mengizinkan UPDATE/DELETE pada ledger atau audit — langsung gugur di audit.
3. Menaruh aturan putaway/allocation di kode `if` bercabang — tidak bisa disesuaikan per klien.
4. Membangun form panjang untuk operator lapangan.
5. Menunda offline sync ke "fase akhir" — biaya perbaikannya berkali lipat.
6. Nomor dokumen dari `max(id)+1` — tabrakan saat konkuren.
7. Menghapus barang rusak/hilang; harus pindah status, bukan hilang dari jejak.
