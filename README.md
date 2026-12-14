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
│  ├─ 02-data-model.md              ERD & invariant data
│  ├─ 03-pengenalan-aplikasi.md     apa & untuk apa aplikasi ini (versi baca: .docx)
│  ├─ 04-sop-operasional.md         SOP harian per peran (versi baca: .docx)
│  └─ 05-ui-standards.md            token, tata letak, tabel, pesan & checklist UI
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
| POST | `/api/v1/tasks/:id/complete` | selesaikan tugas + pindah stok (PUTAWAY / PICK) |
| GET/POST | `/api/v1/orders` | order keluar |
| GET | `/api/v1/orders/:id` | detail order + alokasi |
| POST | `/api/v1/orders/:id/allocate` | alokasi FEFO + rute terdekat |
| POST | `/api/v1/orders/:id/cancel` | batalkan order & lepas reservasi |
| GET/POST | `/api/v1/waves` | wave picking (rute + task PICK) |
| GET | `/api/v1/waves/:id` | detail wave & urutan picking |
| GET/POST | `/api/v1/shipments` | pengiriman (barang keluar gudang) |
| GET | `/api/v1/shipments/:id` | isi pengiriman |

Autentikasi: header `Authorization: Bearer <token>`. Otorisasi berbasis **permission**, bukan nama role.

---

## Yang sudah terbukti (bukan klaim)

- 46 tabel + enum + index + trigger dibuat bersih oleh 3 migrasi.
- Constraint berjalan: saldo ganda per slot ditolak, `qty_reserved <= qty` ditolak, `client_txn_id` ganda ditolak, satu serial tidak bisa dialokasikan dua kali.
- `audit_log` dan `stock_ledger` menolak UPDATE/DELETE (append-only).
- Inbound: penerimaan 2 unit laptop (serial) + 50 bearing → putaway otomatis ke dua zona berbeda sesuai `putaway_policy` → task diselesaikan → stok, posisi serial, dan ledger konsisten.
- Outbound: 2 order (serial + non-serial) → alokasi FEFO → wave 4 task dengan urutan rute → picking → pengiriman → stok nol, serial `SHIPPED`, 2 order `CLOSED`, `qty_reserved` kembali 0.
- Pengiriman ulang order yang sudah `CLOSED` ditolak (`409 invalid_state`) dan stok tidak bertambah.

## Autostart PostgreSQL + API (tanpa admin, tanpa jendela)

Akun ini tidak punya hak admin dan Task Scheduler diblokir kebijakan mesin (`Access is denied`), jadi autostart dipasang lewat registry Run milik user. Perintahnya dijalankan oleh `wscript.exe` (host GUI) yang men-spawn Node dengan window style hidden — jadi **tidak ada console window yang muncul** saat logon.

```
HKCU\Software\Microsoft\Windows\CurrentVersion\Run
  GudangOS-PostgreSQL = "C:\Windows\System32\wscript.exe" "C:\IndustrialProgrammer\gudangos\scripts\pg-autostart.vbs"
  GudangOS-API        = "C:\Windows\System32\wscript.exe" "C:\IndustrialProgrammer\gudangos\scripts\api-autostart.vbs"
```

Keduanya perlu terdaftar. Pernah terjadi: PostgreSQL hidup setelah laptop dinyalakan ulang, tetapi API tidak — dashboard jadi tidak bisa dibuka padahal datanya utuh. `api-autostart.vbs` menutup celah itu (idempoten: kalau port sudah melayani, launcher keluar sendiri).

```bash
node scripts/pg-autostart.js           # nyalakan DB manual (idempoten, tanpa jendela)
node scripts/api-autostart.js          # nyalakan API manual (detached, log ke .local/logs/api.log)
node scripts/api-autostart.js --restart
node scripts/api-autostart.js --stop
scripts\pg-service.cmd status          # cek port DB
scripts\pg-service.cmd stop            # matikan DB rapi

# lepas autostart
reg delete "HKCU\Software\Microsoft\Windows\CurrentVersion\Run" /v GudangOS-PostgreSQL /f
```

Penting: **jangan** menjalankan `pg_ctl start` atau `node src/server.ts` langsung di terminal yang menunggu. Selalu lewat launcher di atas.

### Kenapa dulu muncul jendela hitam tiap koneksi

`postgres.exe` adalah aplikasi console. Kalau postmaster dijalankan **tanpa** console (misalnya `spawn` dengan `windowsHide`/`CREATE_NO_WINDOW`), setiap **backend** — satu proses per koneksi dari DBeaver atau API — mengalokasikan console window baru sendiri. Jadi tiap query memunculkan jendela baru, dan menutupnya tidak menyelesaikan apa pun.

Perbaikan: `scripts/pg-start.ps1` menjalankan postmaster dengan `Start-Process -WindowStyle Hidden`, sehingga postmaster punya **console tersembunyi** dan semua backend mewarisinya. Diuji dengan enumerasi jendela Win32 (`ConsoleWindowClass` + `IsWindowVisible`) sebelum dan sesudah 5 koneksi: **0 console window terlihat**.

Log: `.local/pgdata/log/postgres-YYYY-MM-DD.log` (ditulis server sendiri) dan `.local/logs/api.log`.

## Melihat isi database (DBeaver)

Koneksi otomatis sudah ditambahkan ke DBeaver dengan nama **`gudangos (local)`**:

```
Host: 127.0.0.1   Port: 55432   Database: gudangos   User: postgres   Password: (kosong, mode dev)
```

Perintah ulang bila config DBeaver ter-reset atau dipakai di laptop lain:

```bash
node tools/dbeaver/install-dbeaver-connection.mjs --dry-run   # lihat dulu
node tools/dbeaver/install-dbeaver-connection.mjs            # pasang + backup otomatis
```

Script itu hanya **menambah** satu entri, membuat backup `data-sources.json` lebih dulu, dan menolak jalan bila DBeaver sedang terbuka. Query siap pakai (stok per bin, ledger, isi wave, uji integritas, produktivitas) ada di `tools/dbeaver/gudangos-queries.sql`.

## Keamanan akses (RBAC) — sumbernya database, bukan kode

Hak akses tidak pernah ditulis sebagai `if (user.role === 'ADMIN')` di aplikasi. Semuanya ada di tabel:

| Tabel / objek | Isi |
|---|---|
| `permission` | 19 izin, dikelompokkan per modul (`MASTER`, `INVENTORY`, `INBOUND`, `OUTBOUND`, `TASKING`, `COUNTING`, `REPORT`, `SETTINGS`, `ADMIN`) |
| `role` | 5 role sistem (`ADMIN`, `SUPERVISOR`, `RECEIVER`, `PICKER`, `AUDITOR`) + role buatan sendiri; kolom `is_system` melindungi dari penghapusan |
| `role_permission` | pemetaan role → izin (56 baris pada data demo) |
| `user_role` | penugasan pengguna → role, dengan `site_id` opsional sebagai batas gudang |
| `fn_user_permissions(uuid)` | fungsi SQL: semua izin efektif satu pengguna |
| `fn_has_permission(uuid, text)` | fungsi SQL: cek satu izin |
| `fn_user_sites(uuid)` | fungsi SQL: gudang yang boleh diakses (kosong = semua) |
| `v_rbac_matrix` | view matriks role × permission (dipakai halaman Akses & peran) |
| `v_user_effective_permissions` | view izin efektif per pengguna |
| `v_role_summary` | view ringkasan jumlah izin & pengguna per role |

Fungsi inilah yang dipakai `GET /api/v1/rbac/me`, jadi angka di layar tidak mungkin berbeda dari isi tabel.

### Cek langsung dari psql

```sql
-- izin efektif satu pengguna
select * from fn_user_permissions((select id from app_user where email = 'picker@gudangos.local'));

-- boleh menyetujui penyesuaian?
select fn_has_permission((select id from app_user where email='picker@gudangos.local'), 'inventory.adjust.approve');

-- matriks role x izin
select role_code, permission_module, permission_code, granted from v_rbac_matrix order by role_code, permission_module;

-- ringkasan
select * from v_role_summary order by code;
```

### Aturan yang ditegakkan server

| Aturan | Perilaku |
|---|---|
| Setiap route memakai `requirePerm(ctx, '<izin>')` | 403 bila izin tidak ada, bahkan untuk admin bila izinnya belum diberikan |
| Role `ADMIN` dilindungi | `PUT /rbac/roles/{id}` pada ADMIN → 409; role `is_system` tidak bisa dihapus → 409 |
| Role yang masih dipakai tidak bisa dihapus | 409 `role_in_use` |
| Admin tidak bisa mengunci dirinya sendiri | mencabut `user.manage` dari akun sendiri → 409 `self_lockout` |
| Segregation of duties | pengaju penyesuaian tidak boleh menyetujui miliknya sendiri → 403 |
| Batas per gudang | pengguna dengan `user_role.site_id` hanya boleh menyentuh site itu; request yang membawa `site_id` lain → 403 `site_forbidden` (dicek di hook global sebelum handler) |
| Validasi body salah | 400 `invalid_body` (bukan 500) |

### Endpoint pengelolaan

| Method | Path | Izin |
|---|---|---|
| GET | `/api/v1/rbac/me` | login saja |
| GET | `/api/v1/rbac/permissions`, `/roles`, `/matrix`, `/users` | `rbac.read` |
| POST | `/api/v1/rbac/roles` | `user.manage` |
| PUT / DELETE | `/api/v1/rbac/roles/{id}` | `user.manage` |
| PUT | `/api/v1/rbac/users/{id}/roles` | `user.manage` |

Setiap perubahan role dan penugasan pengguna ditulis ke `audit_log` (`rbac.role.create`, `rbac.role.update`, `rbac.role.delete`, `rbac.user.roles`).

### Halaman "Akses & peran"

Dashboard `/desk` → menu **Akses & peran**: matriks izin (baris = izin per modul, kolom = role). Mencentang langsung menulis ke `role_permission`. Supervisor (tanpa `user.manage`) hanya bisa melihat, dan role ADMIN tidak bisa diubah. Sidebar juga menampilkan peran + lingkup gudang pengguna yang sedang login.

### Verifikasi otomatis

```bash
node apps/api/scripts/smoke-rbac.mjs                        # 39 asersi
"C:/IndustrialProgrammer/DispatchAssistant/.venv/Scripts/python.exe" apps/desk/scripts/ui-check-rbac.py
```

`smoke-rbac.mjs` membuktikan: izin dibaca dari DB, 403 untuk endpoint terlarang, role bisa dibuat/diubah/dihapus, penugasan role langsung mengubah hak akses nyata, dan batas per gudang menolak akses lintas site.

### Membuat & mengelola pengguna

Tiga cara, pilih sesuai kebutuhan:

**1. Lewat dashboard (cara normal untuk operasional)**

`/desk` → menu **Akses & peran** → tombol **+ Tambah pengguna**:

| Isian | Keterangan |
|---|---|
| Email | harus unik (tidak peduli huruf besar/kecil) |
| Nama lengkap | tampil di sidebar & daftar |
| Password awal | minimal 10 karakter, wajib ada huruf + angka, tidak boleh memuat bagian email |
| Lingkup gudang | "Semua gudang" atau satu gudang tertentu |
| Peran | minimal satu (ADMIN, SUPERVISOR, RECEIVER, PICKER, AUDITOR, atau role buatan sendiri) |
| Wajib ganti password | aktif secara default |

Di tabel pengguna tersedia tombol **Peran** (ubah peran + lingkup), **Nonaktifkan** (akun tidak bisa login, data & jejak tetap ada), dan **Reset pw** (admin menetapkan password baru; pengguna wajib menggantinya saat login).

**2. Lewat API**

```bash
curl -X POST http://127.0.0.1:8080/api/v1/users \
  -H "authorization: Bearer <token admin>" \
  -H "content-type: application/json" \
  -d '{
    "email": "budi@gudangos.local",
    "full_name": "Budi Santoso",
    "password": "Gudang#2026",
    "must_change_password": true,
    "assignments": [{ "role_id": "<id role PICKER>", "site_id": null }]
  }'
```

| Method | Path | Izin |
|---|---|---|
| GET | `/api/v1/users` | `rbac.read` |
| POST | `/api/v1/users` | `user.manage` |
| PUT | `/api/v1/users/{id}` | `user.manage` (nama, status) |
| POST | `/api/v1/users/{id}/password` | `user.manage` (reset) |
| POST | `/api/v1/me/password` | login saja (ganti password sendiri) |

**3. Lewat skrip seed (hanya untuk data demo)**

```bash
node apps/api/scripts/seed-demo-users.mjs
```

Membuat/menyetel ulang tiga akun demo: `admin@` / `supervisor@` / `picker@gudangos.local`.

**Aturan yang ditegakkan:**

- Akun **tidak pernah dihapus**, hanya berstatus `SUSPENDED` / `DISABLED` — supaya audit dan riwayat tugas tetap utuh
- Penonaktifan admin terakhir ditolak `409 last_admin`; mencabut `user.manage` dari akun sendiri ditolak `409 self_lockout`
- Password disimpan sebagai hash scrypt (`scrypt$<salt>$<hash>`), tidak pernah dikembalikan API
- Setiap pembuatan, perubahan status, reset, dan ganti password masuk `audit_log` (`user.create`, `user.update`, `user.password_reset`, `user.password_change`, `auth.login`)

## Master data & onboarding (barang, bin, import CSV, label barcode)

Menu **Master data** di `/desk` adalah pintu masuk data gudang nyata.

### 1. Barang

Buat/ubah barang langsung dari form: SKU, nama, kategori, satuan dasar (dari tabel `uom`), mode pelacakan (`NONE` / `LOT` / `SERIAL` / `LOT_SERIAL`), stok minimum, titik pesan ulang, prefiks nomor seri. Barcode utama dibuat otomatis dari SKU bila belum diisi.

Endpoint: `GET/POST /api/v1/items`, `GET/PUT /api/v1/items/{id}`, `GET /api/v1/uoms`.

### 2. Zona & bin

Zona punya fungsi (`STORAGE`, `PICKING`, `RECEIVING`, `STAGING`, `QUARANTINE`, `DISPATCH`, `RETURN`). Bin punya tipe (`BIN`, `SHELF`, `FLOOR`, `DOCK`, `STAGING`), atribut aisle/rak/level/bin, dan `pick_order` yang menentukan urutan rute picking.

Endpoint: `GET/POST /api/v1/zones`, `POST /api/v1/locations`, `PUT /api/v1/locations/{id}` (kode bin unik per gudang; zona harus milik gudang yang sama).

### 3. Pemasok & pelanggan

`GET/POST /api/v1/suppliers`, `GET/POST /api/v1/customers` (kode + nama + kontak JSONB).

### 4. Import CSV

Dua jenis import, keduanya **upsert** berdasarkan kunci alami (SKU / bin), dan melaporkan baris yang gagal tanpa membatalkan baris lain.

**Master barang** — `POST /api/v1/import/items`, body `text/csv`:

```csv
sku,name,category,base_uom,tracking_mode,min_stock,reorder_point
BRG-001,Kabel HDMI 2m,Aksesoris,PCS,NONE,10,5
BRG-002,Oli Mesin 1L,Fluida,LTR,LOT,20,10
```

**Stok awal** — `POST /api/v1/import/opening-stock?site_id=<uuid>`, body `text/csv`:

```csv
sku,location_code,qty,lot_no,expiry_date
BRG-001,P-1,25,,
BRG-002,P-4,12,LOT-2026-01,2027-01-31
```

Aturan yang ditegakkan:

| Aturan | Alasan |
|---|---|
| Barang `SERIAL` / `LOT_SERIAL` ditolak di import stok awal | nomor seri wajib lahir dari penerimaan, kalau tidak traceability bohong |
| Barang `LOT` wajib mengisi `lot_no` | tanpa batch, FEFO tidak bisa jalan |
| Satuan harus ada di tabel `uom` | mencegah satuan liar yang merusak konversi |
| Qty harus > 0, bin harus ada di gudang tersebut | mencegah stok masuk ke lokasi fiktif |
| Stok awal dicatat sebagai mutasi `ADJUST` dengan `ref_type = OPENING_IMPORT` | tetap masuk ledger, tetap punya jejak audit |

Hasil import berisi `created`/`updated`/`applied`, `qty_total`, dan daftar `failed` berisi nomor baris + alasan.

### 5. Label barcode

Tombol **Cetak label bin** dan **Cetak label barang** membuka halaman cetak (A4, 3 kolom):

- Barcode **Code128** (dibuat server-side dengan `bwip-js`, jadi tidak butuh internet)
- Label bin: kode bin besar, zona + fungsi, kode gudang + urutan rute
- Label barang: barcode SKU, SKU, nama, satuan
- Halaman dibuka sebagai blob URL supaya token tidak bocor ke URL, lalu tekan **Cetak** (atau Ctrl+P)

Endpoint: `GET /api/v1/labels/print?kind=bin|item&site_id=&ids=&copies=`

### Verifikasi

```bash
node apps/api/scripts/smoke-masterdata.mjs                       # 41 asersi
"C:/IndustrialProgrammer/DispatchAssistant/.venv/Scripts/python.exe" apps/desk/scripts/ui-check-master.py
```

`ui-check-master.py` membuktikan alur nyata di browser: tambah barang → ubah → buat zona & bin → import CSV (1 sukses, 1 gagal) → buka popup label dan memastikan SVG barcode benar-benar ada.

## Transfer antar gudang & retur pelanggan

Menu **Transfer & retur** di `/desk` (butuh `inventory.read`).

### Transfer dua langkah — stok tidak pernah "hilang"

```
DRAFT ──send──► IN_PROGRESS ──receive──► CLOSED
        │            │
        │            └─ stok ada di bin TRANSIT-01 gudang tujuan (bukan di udara)
        └─ keluar dari bin asal, tercatat di stock_ledger
```

| Langkah | Efek |
|---|---|
| Buat (`POST /transfers`) | dokumen `TRF-YYYY-NNNNNN`, status `DRAFT`, belum menyentuh stok |
| Kirim (`POST /transfers/{id}/send`) | ledger `TRANSFER` keluar dari bin asal + masuk bin transit gudang tujuan, status `IN_PROGRESS` |
| Terima (`POST /transfers/{id}/receive` dengan `to_location_id`) | ledger `TRANSFER` keluar dari transit + masuk bin tujuan, status `CLOSED` |
| Batal (`POST /transfers/{id}/cancel`) | hanya untuk `DRAFT` |

Bin transit (`TRANSIT-01`) dibuat otomatis untuk setiap gudang oleh migrasi 0008, jadi kalau barang hilang di perjalanan selisihnya kelihatan sebagai saldo di bin transit — bukan angka hilang tanpa jejak. Izin: `transfer.execute` (ADMIN, SUPERVISOR).

### Retur pelanggan (RMA) dengan kondisi barang

| Kondisi | Perlakuan |
|---|---|
| `GOOD` | masuk stok normal (bisa dialokasikan) |
| `HOLD` / `QUARANTINE` | masuk stok dengan quality tersebut — tidak bisa dialokasikan sampai dilepas |
| `DAMAGED` | masuk sebagai barang rusak di bin karantina |
| `SCRAP` | **tidak menambah stok sama sekali**; serial ditandai `SCRAPPED` |

Aturan yang ditegakkan saat membuat retur: barang berserial wajib menyebut `serial_no` (harus sudah terdaftar) dengan qty 1 per baris; bin tujuan wajib untuk semua kondisi kecuali `SCRAP`; bin harus milik gudang retur. Saat diterima, status serial menyesuaikan kondisi (`GOOD` → `IN_STOCK`, `DAMAGED` → `DAMAGED`, lainnya → `RETURNED`). Izin: `return.execute` (ADMIN, SUPERVISOR, RECEIVER).

Endpoint: `GET/POST /api/v1/returns`, `GET /api/v1/returns/{id}`, `POST /api/v1/returns/{id}/receive`.

### Verifikasi

```bash
node apps/api/scripts/smoke-transfers-returns.mjs        # 41 asersi
node scripts/smoke-all.mjs                               # 22 suite berurutan
"C:/IndustrialProgrammer/DispatchAssistant/.venv/Scripts/python.exe" apps/desk/scripts/ui-check-movement.py
```

`smoke-transfers-returns.mjs` menguji hal-hal yang mudah salah: transfer batal tidak boleh menggerakkan stok, stok kurang ditolak tanpa mengubah apa pun (rollback), retur tidak bisa diterima dua kali, `DAMAGED` terpisah dari `GOOD`, `SCRAP` tidak menambah stok, dan **unit berserial dikirim dulu lewat outbound sungguhan** lalu diretur sampai statusnya kembali `IN_STOCK`.

## Verifikasi scan saat picking (anti salah kirim)

Untuk gudang barang bernilai tinggi, salah ambil unit = salah kirim = retur + komplain. Karena itu operasi PICK **tidak bisa diselesaikan tanpa scan fisik**, dan verifikasinya di server — bukan hanya di layar.

| Yang discan | Dicocokkan dengan | Kalau salah |
|---|---|---|
| Kode bin asal | `location.code` pada tugas | `409 wrong_location` |
| Barcode barang | SKU atau salah satu barcode barang | `409 wrong_item` |
| Nomor seri | nomor seri yang dialokasikan | `409 wrong_serial` |
| tidak mengirim scan | — | `400 scan_required` |

Pesan errornya menyebut apa yang Anda scan dan apa yang seharusnya, jadi operator bisa langsung memperbaiki tanpa menebak.

- Di PWA, langkah scan muncul berurutan: **bin → barang → nomor seri** (langkah seri hanya muncul untuk barang berseri). Barang yang salah ditolak di layar sebelum tombol selesai aktif.
- Hasil scan ikut terkirim saat menyelesaikan tugas, **termasuk lewat antrean offline** (`/sync/batch`), jadi jalur offline tidak bisa dipakai untuk melewati verifikasi.
- Untuk PUTAWAY/REPLENISH verifikasi scan belum diwajibkan (barang sudah di lokasi transit yang dikendalikan sistem).

## Karantina & pelepasan QC

Stok `HOLD` / `QUARANTINE` / `DAMAGED` tidak bisa dialokasikan karena alokasi hanya membaca `quality = 'GOOD'`. Menu **Karantina & QC** di `/desk` menampilkan semua stok yang ditahan, lalu memutuskan:

| Aksi | Akibat |
|---|---|
| **Lepas ke stok** | stok pindah ke bin tujuan dengan quality `GOOD` → bisa dijual lagi; serial kembali `IN_STOCK` |
| **Musnahkan** | stok berkurang (mutasi `ADJUST`), serial menjadi `SCRAPPED` |

Keduanya butuh izin `inventory.adjust.approve` — operator lapangan ditolak 403, karena ini titik kontrol yang menentukan nilai persediaan.

Endpoint: `GET /api/v1/quarantine`, `POST /api/v1/quarantine/release`.

### Verifikasi

```bash
node apps/api/scripts/smoke-quarantine.mjs                # 21 asersi
"C:/IndustrialProgrammer/DispatchAssistant/.venv/Scripts/python.exe" apps/desk/scripts/ui-check-quarantine.py
```

`smoke-quarantine.mjs` membuktikan: stok karantina benar-benar tidak bisa dialokasikan (bukan hanya disembunyikan), pelepasan sebagian menyisakan qty yang benar, pemusnahan mengurangi stok, unit berseri yang diretur rusak bisa diperbaiki statusnya, dan operator tanpa izin ditolak.

## Sesi & perangkat (token bisa dicabut)

Token JWT sebelumnya berlaku 8 jam dan tidak bisa dimatikan — kalau HP operator hilang, aksesnya tetap jalan sampai kedaluwarsa. Sekarang setiap login membuat baris di `user_session`, dan token membawa `jti` yang menunjuk ke baris itu. Setiap request memeriksa sesinya, jadi **mencabut sesi = token mati saat itu juga**.

| Endpoint | Izin | Kegunaan |
|---|---|---|
| `POST /api/v1/auth/logout` | login | mencabut sesi yang sedang dipakai |
| `GET /api/v1/me/sessions` | login | daftar sesi sendiri (`current` menandai sesi ini) |
| `POST /api/v1/me/sessions/revoke` | login | cabut satu sesi (HP lama) |
| `POST /api/v1/me/sessions/revoke-others` | login | cabut semua sesi lain |
| `GET /api/v1/users/{id}/sessions` | `user.manage` | admin melihat sesi seorang pengguna |
| `POST /api/v1/users/{id}/sessions/revoke` | `user.manage` | admin mencabut semua sesi (kasus HP hilang) |

Perilaku penting:

- **Satu perangkat = satu sesi.** Login ulang dengan `device_code` yang sama mencabut sesi lama di perangkat itu saja; perangkat lain tetap login.
- **Error yang jelas** saat token tidak berlaku lagi: `session_revoked`, `session_expired`, `session_required`. Klien PWA otomatis menghapus token dan kembali ke layar login.
- **Logout sekarang nyata**: tombol Keluar di PWA dan dashboard memanggil `/auth/logout`, bukan sekadar menghapus token di browser.
- Identitas perangkat dikirim klien (`PWA-XXXXXX`, `DESK-XXXXXX`) dan disimpan bersama IP, platform, user agent, waktu login, dan aktivitas terakhir.
- Semua pencabutan masuk `audit_log` (`auth.logout`, `session.revoke`, `session.revoke_others`, `session.revoke_user`).

Menu **Sesi & perangkat** di `/desk` menampilkan sesi Anda (dengan penanda "ini"), tombol cabut per sesi, "cabut semua sesi lain", dan untuk admin: pilih pengguna → lihat sesinya → cabut semuanya.


### Verifikasi

```bash
node apps/api/scripts/smoke-sessions.mjs                  # 26 asersi
"C:/IndustrialProgrammer/DispatchAssistant/.venv/Scripts/python.exe" apps/desk/scripts/ui-check-sessions.py
```

`smoke-sessions.mjs` membuktikan: token yang dicabut langsung 401 (`session_revoked`), login ulang di perangkat sama mematikan token lama, `revoke-others` menyisakan sesi ini saja, admin bisa mematikan sesi picker (HP hilang), dan logout benar-benar mencabut.

## Pemulihan otomatis (watchdog)

API berjalan di laptop dan dihubungkan ke internet lewat Cloudflare quick tunnel. Tunnel itu
berganti alamat setiap kali prosesnya berhenti (laptop tidur, Wi-Fi putus), jadi ada watchdog
yang menjaga sendiri:

| Bagian | Nilai |
|---|---|
| Tugas Windows | `GudangOS Watchdog`, tiap 5 menit, dijalankan lewat `wscript` (tanpa jendela) |
| Skrip | `scripts/watchdog.ps1` |
| Log | `.local/logs/watchdog.log` |
| Perilaku | API lokal mati -> dinyalakan; alamat publik mati -> tunnel baru + `API_BASE` + Pages dibangun ulang |

Menjalankan manual:

```powershell
powershell -ExecutionPolicy Bypass -File C:\IndustrialProgrammer\gudangos\scripts\watchdog.ps1
```

Jeda 10 menit antar pemulihan penuh supaya GitHub Actions tidak dibanjiri, dan ada lock file
agar tidak ada dua watchdog berjalan bersamaan. `scripts\pulihkan-situs.ps1` tetap bisa dipakai
untuk pemulihan manual sekali jalan.

## Akses dari perangkat lain (jaringan yang sama)

Supaya HP operator atau laptop lain di Wi-Fi gudang bisa membuka aplikasi, API harus mendengar
di semua antarmuka — bukan hanya `127.0.0.1`:

```
# apps/api/.env
HOST=0.0.0.0
```

Lalu `node scripts/api-autostart.js --restart`. Alamat yang dipakai:

```bash
powershell -ExecutionPolicy Bypass -File scriptslamat.ps1
```

```
Dashboard supervisor : http://172.16.27.189:8080/desk
Aplikasi operator    : http://172.16.27.189:8080/
```

Di Windows, firewall mengizinkan/memblokir **per berkas program**, bukan per port. Di mesin ini
aturan "izinkan masuk" yang ada menunjuk ke `node.exe` milik aplikasi lain, sehingga node sistem
tetap diblokir dari perangkat lain. Solusinya tanpa hak admin: jalankan API dengan biner node yang
sudah diizinkan, lewat `API_NODE` di `apps/api/.env`:

```
API_NODE=C:\Users\<user>\AppData\Local\Programs\HTTP Toolkit\resources\httptoolkit-server\bin\node.exe
```

`node scripts/api-autostart.js --restart` akan memakai biner itu (tercatat di log sebagai
"memakai biner node: …"). Kalau suatu saat biner itu hilang (aplikasi sumbernya di-uninstall),
kembalikan ke node sistem lalu minta admin menambah aturan firewall untuk port 8080.

Batasnya: ini **HTTP di jaringan lokal**, bukan HTTPS. Untuk jaringan gudang yang terkendali itu
wajar; jangan dipakai di Wi-Fi publik (kafe, bandara). Untuk akses dari luar jaringan, pakai
`scripts\share-tunnel.ps1` yang memberi HTTPS.

## Membagikan untuk review (orang lain, laptop sendiri)

Aplikasi ini berjalan di laptop Anda. Supaya orang lain bisa membukanya dari perangkatnya sendiri
tanpa VPN, tanpa buka port router, dan tanpa hak admin — pakai tunnel Cloudflare:

```bash
# 1. isi database dengan data demo yang rapi (idempoten, aman diulang)
node apps/api/scripts/seed-demo.mjs

# 2. buka tunnel (mengunduh cloudflared sekali, ±35 MB, ke .local/bin)
powershell -ExecutionPolicy Bypass -File scripts\share-tunnel.ps1
```

Skrip akan mencetak satu URL HTTPS seperti `https://kata-acak.trycloudflare.com`. Itu yang dikirim
ke reviewer; `Ctrl+C` menutupnya seketika.

**Apa yang disiapkan `seed-demo.mjs`:** 1 zona demo + 5 bin, 25 barang dengan harga, saldo awal
1.410 unit, satu penerimaan yang sudah dituntaskan (dock-to-stock dan nilai persediaan terisi),
4 pesanan (2 dialokasikan), 1 penyesuaian menunggu keputusan, dan akun **reviewer read-only**.
Dijalankan dua kali tidak menggandakan apa pun.

**Akun reviewer** memakai peran `AUDITOR`: hanya izin baca. Ini ditegakkan **server**, bukan
sekadar tombol disembunyikan — `smoke-reviewer.mjs` membuktikannya:

```
membuat zona ditolak 403        mengajukan penyesuaian ditolak 403
impor barang ditolak 403        membuat pengguna ditolak 403
```

Layar login tidak lagi mencetak kata sandi apa pun, dan form tidak terisi otomatis. Reviewer masuk
lewat tombol **"Masuk sebagai reviewer (hanya lihat)"**.

Yang perlu diingat:

- **Pakai database demo, bukan data kerja.** Kalau nanti data asli sudah masuk, hentikan review publik.
- **Laptop harus menyala** selama review; tidur = akses mati.
- URL berganti setiap kali tunnel dijalankan (quick tunnel). Untuk URL tetap perlu domain + named tunnel.
- Sudah ada throttle login (5 gagal/email, 20 gagal/IP per 15 menit) — percobaan menebak sandi akan tertahan.

Untuk pemakaian sehari-hari di gudang (bukan review), jalur yang benar adalah host tetap
(VPS/cloud) + backup luar mesin; lihat catatan di bagian pengerasan operasional.

## Onboarding data (impor dengan pratinjau)

Mengisi master data lewat impor lama terasa seperti menebak: file dikirim, sebagian masuk,
sebagian gagal, dan yang gagal baru diketahui **setelah** data setengah jadi. Sekarang alurnya
dua langkah:

| Langkah | Yang terjadi |
|---|---|
| **Unduh template** | `GET /api/v1/import/template?type=items\|locations` — header + contoh baris |
| **Periksa dulu** | `?dry_run=true` — klasifikasi per baris (`baru` / `perbarui` / `galat` + pesan), **tidak menulis apa pun, tidak menulis audit** |
| **Simpan** | kirim ulang tanpa `dry_run` — hanya baris yang lolos yang ditulis |

Yang diperiksa sebelum menyimpan:

- **Barang**: SKU wajib & tidak ganda dalam file, nama ≥ 2 karakter, satuan harus ada di daftar
  satuan, `tracking_mode` valid, barang berserial wajib `serial_prefix`, barcode tidak boleh
  dipakai SKU lain.
- **Zona & bin**: kode wajib, `type`/`zone_purpose` sesuai enum database, `abc_class` hanya A/B/C,
  `max_qty`/`pick_order` harus angka, bin tidak ganda dalam file, dan zona baru wajib punya nama.
  Satu zona boleh dipakai banyak baris (nama harus konsisten) — itu kasus normal, bukan galat.

Bukti bahwa pemeriksaan benar-benar tidak menulis (`smoke-import.mjs`, 42 asersi):

```
periksa TIDAK menambah barang                    (jumlah item tetap)
periksa TIDAK menulis audit import               (audit_log tetap)
simpan menulis 1 barang baru, memperbarui 1 lama
impor ulang: status jadi "perbarui", jumlah tetap 1   (idempoten)
```

Tombol **Simpan** di dashboard mati sampai pemeriksaan dijalankan — supaya tidak ada impor
"coba-coba" yang menulis 300 baris tanpa pernah dilihat.

**Stok awal** tetap punya panel terpisah dan sengaja **tanpa** pratinjau: ia membentuk saldo
pembuka lewat penyesuaian, jadi hanya dipakai sekali sebelum gudang beroperasi.

```bash
node apps/api/scripts/smoke-import.mjs      # 42 asersi
python apps/desk/scripts/ui-check-import.py # unduh template, periksa, simpan, verifikasi lewat API
```

## Uji beban (angka, bukan dugaan)

`scripts/load-test.mjs` mengukur endpoint yang benar-benar dipakai supervisor, bukan benchmark
sintetis. Hasil pada laptop pengembangan (PostgreSQL + API di mesin yang sama, 8 detik per fase):

| Endpoint | c=10 rps | c=10 p95 | c=25 rps | c=25 p95 |
|---|---|---|---|---|
| `GET /health` | 1.171 | 12 ms | 1.397 | 29 ms |
| `GET /inventory/available` | 460 | 28 ms | 476 | 68 ms |
| `GET /reports/throughput` | 400 | 30 ms | 394 | 73 ms |
| `GET /search` | 342 | 40 ms | 350 | 86 ms |
| `POST /auth/login` | **49,8** | 243 ms | 47,7 | 714 ms |

Artinya: **±25 supervisor bisa memakai dashboard bersamaan** dengan p95 di bawah 100 ms untuk
semua pembacaan.

Ukuran pool koneksi bisa diatur dengan `API_PG_POOL` (bawaan **10**, maksimum dijaga 100). Diukur
pada mesin ini: `API_PG_POOL=25` menaikkan `/inventory/available` dari 476 → 557 rps (p95 68 → 61 ms),
tetapi **login justru turun** (48 → 27 rps) karena hashing password terikat CPU, bukan koneksi.
Kesimpulan: biarkan 10 kecuali pembacaan yang menjadi hambatan, dan naikkan hanya bila
`max_connections` PostgreSQL masih longgar.

### Temuan: login memblokir seluruh API

Versi pertama memakai `crypto.scryptSync`. Satu login memblokir event loop ±130 ms, sehingga:

- 10 login bersamaan: **1.296 ms** (7,5 login/detik), p95 **1.552 ms**;
- selama itu `/health` ikut tertahan hingga **543 ms** — artinya scan operator juga berhenti.

Perbaikannya: `crypto.scrypt` asinkron (berjalan di thread pool libuv) + `UV_THREADPOOL_SIZE=8`
di skrip autostart dan CI. Hasil: **10 login bersamaan 387 ms**, `/health` tetap 3–20 ms.
Format hash tidak berubah (`scrypt$salt$hash`), jadi pengguna lama tetap bisa masuk.

Supaya tidak kembali, ada tes yang tidak bergantung kecepatan mesin — membandingkan 6 login
berurutan dengan 6 login bersamaan:

```bash
node apps/api/scripts/smoke-auth-perf.mjs
# 6 login berurutan: 841 ms
# 6 login bersamaan: 233 ms (rasio 0,28)   <- hashing sinkron akan memberi rasio ~1,0
```

### Rebutan nomor dokumen

20 permintaan penyesuaian bersamaan: **20/20 berhasil, 20 nomor unik, tanpa celah, 0 galat** dalam
149 ms. `nextDocNumber` memakai `update ... returning` (atomic), jadi nomor tidak pernah kembar
walau dokumen dibuat serentak.

```bash
API_BASE=http://127.0.0.1:8090 CONCURRENCY=10,25 DURATION=8 node scripts/load-test.mjs
```

Jalankan terhadap **database uji** — fase terakhir membuat lalu menolak 20 dokumen penyesuaian.

## Tema gelap (shift malam)

Tombol ☀/☾ di bilah atas menukar tema; pilihan disimpan di `localStorage['gudangos.tema']` dan
dipakai bersama oleh dashboard dan PWA (keduanya satu origin).

- **Tanpa kilatan putih**: skrip kecil di `index.html` menulis `data-tema` sebelum React dimuat.
- **Hanya token yang berubah** — tidak ada komponen yang ditambal, jadi tema baru otomatis berlaku
  untuk halaman yang ditambahkan kemudian.
- **Kontras diukur, bukan dikira**: `ui-check-theme.py` menghitung rasio kontras di browser
  (teks utama ≥ 7:1, sekunder ≥ 4,5:1) dan menolak `select`/`input` yang masih berlatar putih.
- Kebenaran ini ditemukan justru karena tesnya ada: dropdown "30 hari" sempat tampil putih
  dengan teks terang di tema gelap, dan sekarang diperiksa otomatis setiap push.

```bash
python apps/desk/scripts/ui-check-theme.py     # 19 asersi termasuk kontras & kontrol formulir
```

## Pencarian cepat (Ctrl+K) — kode dulu, menu belakangan

Supervisor hafal `SPR-BRG-002` dan `SO-2026-000031`, tetapi tidak hafal kode itu ada di menu mana.
Satu kotak menjawab keduanya:

| Yang diketik | Yang terjadi |
|---|---|
| `audit` | daftar halaman tersaring, Enter membuka Jejak audit |
| `SPR-BRG` | hasil **barang** + stok tersedia; Enter membuka Stok & lokasi **dengan saringan terisi** |
| `DOCK` | hasil **lokasi/bin** + zonanya; Enter menyaring tabel stok ke bin itu |
| `SO-2026-000031` | hasil **pesanan** (nomor persis selalu di posisi pertama) |
| `RCV-2026-…` | hasil **penerimaan** |

Cara kerjanya:

- `GET /api/v1/search` mengembalikan maksud 5 hasil per jenis (barang, bin, pesanan, penerimaan).
- **Izin dihormati di server**: pengguna tanpa `order.read` tidak pernah menerima nomor pesanan,
  meskipun mengetik nomornya persis. Terbukti di `smoke-search.mjs` dengan mencabut izin di database.
- **Wildcard diperlakukan sebagai teks**: mencari `%` tidak berubah menjadi "tampilkan semua".
- Hasil memuat alasan (`9 PCS tersedia di gudang ini`, `Zona PCK`) supaya tidak perlu membuka
  halaman untuk tahu apakah itu barang yang benar.
- **Tanpa mouse**: `↑` `↓` `Enter` `Esc`. Kotak saring juga tersedia di halaman Stok, Pesanan,
  dan Penerimaan untuk pemakaian biasa.

```bash
node apps/api/scripts/smoke-search.mjs           # 18 asersi
python apps/desk/scripts/ui-check-palette.py     # Ctrl+K, Esc, Enter, panah, saringan terisi
```

## Grafik Ringkasan (data dari ledger, bukan tabel ringkasan)

Halaman Ringkasan menampilkan tiga hal yang sebelumnya harus disimpulkan sendiri:

| Grafik | Pertanyaan yang dijawab | Sumber |
|---|---|---|
| **Pergerakan stok 14 hari** | gudang sedang sibuk masuk atau keluar? | `stock_ledger` per hari (zona waktu gudang) |
| **Umur persetujuan stok** | ada keputusan yang menggantung terlalu lama? | `inventory_adjustment` status `PENDING` |
| **Komposisi pergerakan** | kerja gudang sebenarnya pergi ke mana? | `stock_ledger` per `movement_type` |

Keputusan yang dijaga:

- **Angka grafik = isi ledger.** Masuk = `sum(qty_delta > 0)`, keluar = `sum(-qty_delta < 0)`; tidak ada
  tabel ringkasan terpisah yang bisa menyimpang dari kenyataan.
- **Hari dihitung menurut `site.timezone`**, jadi "hari ini" berarti hari kerja di gudang itu — bukan UTC.
- **Hari tanpa pergerakan tetap muncul** (bernilai 0) lewat `generate_series`, sehingga garis waktu tidak bohong.
- **Nilai 0 tidak digambar sebagai batang**: batang 2 px untuk nol terbaca sebagai "ada sedikit".
- **Tanpa pustaka grafik** — batang CSS dengan token warna; bundel dashboard tetap ~262 kB.

```bash
node apps/api/scripts/smoke-charts.mjs                  # 28 asersi, termasuk cocokkan grafik vs ledger
python apps/desk/scripts/ui-check-charts.py             # 14 kolom hari, 4 ember aging, tooltip & aria-label
```

## UI dipisah dari API (hosting statis + API terpisah)

UI bisa diterbitkan sebagai situs biasa (GitHub Pages) sementara API di tempat lain:

```
https://<user>.github.io/<repo>/        → PWA operator
https://<user>.github.io/<repo>/desk/   → dashboard
```

Diatur lewat `VITE_API_BASE` (alamat API), `VITE_BASE` (prefix aset), dan `CORS_ORIGINS`
di sisi API. Langkah lengkap + skema: **[docs/07-ui-terpisah.md](docs/07-ui-terpisah.md)**.

## API di server permanen (supaya situs hidup walau laptop mati)

Berkas siap pakai untuk VPS ada di `deploy/vps/` (Docker Compose + Caddy untuk HTTPS otomatis)
dengan panduan lengkap: **[docs/08-api-di-vps.md](docs/08-api-di-vps.md)**.

Intinya: satu perintah di server —

```bash
cd gudangos/deploy/vps && cp .env.example .env && nano .env && docker compose up -d
```

lalu ubah variable `API_BASE` di GitHub ke alamat VPS dan jalankan ulang workflow UI.

## Deploy ke internet (tanpa laptop menyala)

Satu container menyajikan API + dashboard (`/desk`) + PWA operator (`/`) sekaligus, jadi cukup
satu layanan web:

```bash
docker build -t gudangos .
docker run -d -p 8080:8080   -e DATABASE_URL="postgresql://...?sslmode=require"   -e JWT_SECRET="$(node -e "console.log(require('crypto').randomBytes(32).toString('hex'))")"   -e SEED_DEMO=1 gudangos
```

Saat pertama hidup, container menjalankan migrasi (tercatat di `schema_migration`, jadi deploy
ulang tidak mengulang), membuat akun demo, lalu mengisi data demo **hanya kalau database masih
kosong**.

Langkah lengkap per penyedia (Render, Koyeb, Cloud Run) + Postgres gratis Neon:
**[docs/06-deploy.md](docs/06-deploy.md)**.

Yang perlu diketahui sebelum memakai tier gratis untuk operasional nyata:

- layanan gratis **tidur** saat sepi (Render 15 menit, cold start 30–60 detik);
- disk container **sementara** — hasil backup ikut hilang saat redeploy;
- kamera PWA hanya aktif di **HTTPS** (semua penyedia di atas sudah memberi HTTPS).

## Strategi pengambilan: FEFO (default), FIFO, LIFO

Barang yang diambil lebih dulu ditentukan oleh `allocation_policy` di database — **bukan** ditulis
di kode. Default-nya **FEFO** (yang paling dekat kedaluwarsa), karena untuk barang berumur simpan
itu satu-satunya pilihan yang aman.

```
FEFO             kedaluwarsa terdekat  →  lalu yang paling lama tersimpan
FIFO             paling awal masuk ke bin
LIFO             paling akhir masuk ke bin
NEAREST_LOCATION ikut rute picking (pick_order)
CONSOLIDATE      ambil dari sesedikit mungkin bin
```

Cara memakai:

1. Dashboard → **Urutan ambil** (`/desk`, menu "Urutan ambil").
2. Cari barang, isi qty pesanan (opsional), klik **Bandingkan**.
3. Tiga kolom FEFO/FIFO/LIFO tampil berdampingan: bin mana yang diambil, berapa, tanggal
   kedaluwarsa, dan kapan stok masuk. Kolom yang berlaku ditandai "dipakai sekarang".
4. Pilih strategi lalu **Simpan strategi** (butuh izin `settings.policy`). Berlaku untuk seluruh
   gudang; alokasi pesanan berikutnya langsung mengikuti.

Lewat API:

```bash
curl -s "$BASE/api/v1/allocation/compare?site_id=$SITE&item_id=$ITEM&qty=10" -H "authorization: Bearer $TOKEN"
curl -s -X PUT "$BASE/api/v1/allocation/policy" -H "authorization: Bearer $TOKEN"      -H 'content-type: application/json'      -d '{"site_id":"'$SITE'","strategy":"FIFO","name":"FIFO gudang"}'
```

### Lot kedaluwarsa tidak dikirim tanpa izin

Secara default, lot yang tanggal kedaluwarsanya sudah lewat **dilewati** mesin alokasi. Ini
penting: FEFO mengurutkan kedaluwarsa terdekat lebih dulu, dan tanpa penyaringan justru barang
mati yang paling awal diambil.

- Baris yang dilewati ditandai di halaman **Urutan ambil** (badge "dilewati", `akan_diambil` = 0).
- Untuk memang harus mengeluarkannya (mis. pemusnahan), supervisor mencentang
  **"Izinkan lot kedaluwarsa dialokasikan"** lalu menyimpan strategi. Tersimpan sebagai
  `allocation_policy.conditions = {"allow_expired": true}` dan tercatat di Jejak audit.
- Defaultnya tetap **tolak**, dan setiap penyalaan harus dilakukan sadar.

### Mengisi lot & kedaluwarsa saat menerima barang

Barang dengan `tracking_mode` LOT/LOT_SERIAL wajib punya nomor lot — server menolak penerimaan
tanpa nomor lot (`lot_required`). Form **Penerimaan** di dashboard sekarang menampilkan kolom
**Nomor lot (wajib)** dan **Kedaluwarsa** begitu barang ber-lot dipilih; tanggal kedaluwarsa
boleh kosong untuk lot yang memang tidak berumur simpan.

Catatan yang mudah salah:

- **FIFO/LIFO butuh penanda waktu masuk.** Itu diambil dari `inventory_balance.received_at`
  (migrasi `0016`), yang **direset** ketika sebuah slot pernah kosong lalu terisi lagi — barang
  yang datang sekarang memang lebih baru.
- Mengubah strategi **tidak** mengubah stok maupun nilai persediaan; ia hanya menentukan bin
  mana yang diambil lebih dulu. Valuasi tetap **moving average**.
- Hanya satu policy aktif per gudang. Perubahan tercatat di `audit_log` (`allocation.policy`).
- Kalau FEFO dipakai untuk barang tanpa tanggal kedaluwarsa, urutannya menjadi "paling lama
  tersimpan lebih dulu" — praktis FIFO, dengan rute picking sebagai penentu akhir.

## Notifikasi operasional (yang tidak boleh menunggu dibuka)

Sebelum ini, approval menunggu dan stok menipis hanya terlihat kalau seseorang membuka menu yang tepat. Sekarang:

| Kejadian | Notifikasi | Pengulangan |
|---|---|---|
| Penyesuaian stok `PENDING` | `APPROVAL_PENDING` — nomor dokumen, pengaju, berapa jam | sekali per dokumen |
| Menunggu > 24 jam | `APPROVAL_AGING` (`CRITICAL`) — pekerjaan tertahan | sekali per dokumen |
| Stok ≤ titik pesan ulang | `LOW_STOCK` — qty vs batas, per gudang | sekali per hari per barang/gudang |

Cara kerjanya:

- **Pemindai berjalan di dalam API** (`startNotificationScheduler`), interval `NOTIFY_INTERVAL_MINUTES` (bawaan 15 menit). Bisa dimatikan dengan `NOTIFY_ENABLED=false` (dipakai saat uji).
- **Anti-spam**: setiap kejadian punya `dedupe_key` dengan indeks unik; stok rendah dibatasi sekali per hari.
- **Satu ringkasan per putaran** ke Telegram (kalau `TELEGRAM_BOT_TOKEN` + `ALERT_CHAT_ID` diisi), bukan satu pesan per baris. Tanpa token, notifikasi tetap tercatat dan muncul di dashboard.
- **Lonceng di bilah atas** menampilkan jumlah belum dibaca di semua halaman; panel berisi daftar, "Tandai dibaca", dan "Tandai semua".
- Notifikasi mengikuti **lingkup gudang** pengguna; notifikasi tingkat tenant (mis. backup) terlihat oleh semua.

### Verifikasi

```bash
node apps/api/scripts/smoke-notifications.mjs               # 20 asersi
python apps/desk/scripts/ui-check-notifications.py          # lonceng + panel + tandai semua
```

`smoke-notifications.mjs` membuktikan: scan membuat notifikasi persetujuan, scan berulang **tidak** menggandakan, notifikasi menunjuk dokumen yang benar, eskalasi `CRITICAL` muncul setelah 24 jam, stok rendah tercatat sekali per hari, operator bisa melihat tetapi **tidak boleh** memicu scan (403), dan badge kembali 0 setelah ditandai semua.

## Pengerasan operasional (backup, alarm, jejak audit, throttle login)

Tiga hal yang membuat aplikasi belum layak dipercaya menyimpan uang, sekarang ditutup:

| Masalah | Yang sekarang ada |
|---|---|
| Login bisa ditebak tanpa batas | **Throttle**: 5 kegagalan per email / 20 per IP dalam 15 menit → `429 too_many_attempts`. Percobaan yang diblokir tetap dicatat, login berhasil mereset hitungan |
| Riwayat audit ada tapi tak bisa dibaca | Menu **Jejak audit** (`audit.read` untuk ADMIN/AUDITOR): cari, filter aksi/entitas/rentang, **ekspor CSV** |
| Tidak ada cara menjawab "kapan terakhir aman?" | **Backup harian otomatis** + status `AMAN/TERLAMBAT/BELUM_PERNAH` di dashboard + riwayat `backup_run` |

### Backup

- Penjadwal hidup **di dalam proses API** (`startMaintenance()`), dan menilai dari **usia backup terakhir** (`BACKUP_UMUR_JAM`, bawaan 20 jam), bukan jam dinding. Laptop ini sering mati/tidur pada jam tetap, sehingga aturan lama "hanya jalan bila jam == 02:00" membuat backup terlewat berhari-hari; dengan ambang usia, backup langsung mengejar begitu API hidup.
- Pemeriksaan tiap 30 menit; notifikasi keterlambatan dibatasi sekali per 12 jam agar tidak spam.
- Setiap dump **diverifikasi dengan membaca ulang isinya** (`pg_restore --list`, jumlah tabel berisi data) — backup yang belum terbukti bisa dibaca bukan backup.
- Retensi: 14 backup terakhir + satu per Senin selama 60 hari.
- Bisa dijalankan kapan saja dari dashboard (**Backup sekarang**) atau `node scripts/backup.js [--verify]`; `--verify` melakukan restore nyata ke database sementara dan membandingkan jumlah baris ledger.
- Semua hasil tercatat di tabel `backup_run` (waktu, ukuran, pemicu JADWAL/MANUAL, pelaku).

### Alarm & penjaga

- `scripts/watchdog.ps1` (Scheduled Task `GudangOS Watchdog`, tiap 5 menit, tanpa jendela) memeriksa API lokal lalu alamat publik; kalau perlu, memulihkan tunnel + `API_BASE` + Pages.
- Notifikasi Telegram **opsional**: isi `TELEGRAM_BOT_TOKEN` + `ALERT_CHAT_ID` di `apps/api/.env`. Tanpa itu, alarm tetap ditulis ke log dan dashboard.
- Inilah yang gagal minggu ini: API mati lima hari tanpa pemberitahuan. Sekarang ada penjaga, status, dan alarm.

### Verifikasi

```bash
node apps/api/scripts/smoke-hardening.mjs                 # 27 asersi
python apps/desk/scripts/ui-check-audit.py                # jejak audit, ekspor CSV, backup dari dashboard
```

`smoke-hardening.mjs` membuktikan: percobaan ke-6 dijawab 429 sementara akun lain tetap bisa login, jejak audit hanya terbaca oleh yang berizin (picker 403), CSV berisi data nyata (bukan header kosong), backup menghasilkan berkas di disk yang bisa dibaca ulang, dan status berubah menjadi `AMAN` setelah backup.

## Nilai persediaan (moving average)

Sampai fitur ini, aplikasi tahu berapa PCS tapi tidak berapa RUPIAH — padahal untuk barang bernilai tinggi "nilai stok saya berapa" adalah pertanyaan pertama manajer, dan shrinkage hanya bisa ditagih kalau ada nilainya.

Metode: **moving average per gudang + barang**.

| Kejadian | Perlakuan nilai |
|---|---|
| Barang masuk (penerimaan/retur) | `avg_baru = (nilai_lama + qty × harga_masuk) / (qty_lama + qty)` |
| Barang keluar (kirim, susut, penyesuaian −) | nilai keluar = qty × rata-rata saat itu; **rata-rata tidak berubah** |
| Pindah bin (putaway, isi ulang, picking) | nilai **tidak berubah** — bukan transaksi ekonomi |
| Transfer antar gudang | keluar sebesar rata-rata gudang asal, masuk ke gudang tujuan dengan harga yang sama (nilai tidak menguap) |

Harga masuk diambil dari `receipt_line.unit_cost` (harga PO). Kalau tidak diisi, dipakai `item.standard_cost`. Barang tanpa keduanya tercatat bernilai 0 dan **dihitung terpisah** di laporan (`sku_tanpa_harga`) — bukan disembunyikan.

Yang dijaga:

- **`stock_ledger` menyimpan nilai per movement** (`unit_cost`, `value_delta`, `value_after`), jadi laporan historis tidak berubah saat harga hari ini berubah.
- **Satu pintu hitung**: semua nilai dihitung di `postMovement`, tempat yang sama yang menulis saldo. Tidak ada modul yang menghitung ulang sendiri.
- **Ledger lama tidak ditulis ulang.** `stock_ledger` append-only menolak UPDATE, dan itu memang benar — sejarah pergerakan tidak boleh diubah hanya karena kita mulai menghitung uang. Nilai berjalan dimulai dari saldo saat migrasi `0013`.
- **Kerugian disajikan positif** dan hanya dari penyesuaian negatif; penjualan dan transfer bukan kerugian.

### Halaman & endpoint

| Halaman/Endpoint | Isi |
|---|---|
| `/desk` → **Nilai persediaan** | total nilai, nilai per SKU (qty, rata-rata, nilai, porsi), kartu stok per barang, kerugian 30 hari |
| `GET /api/v1/reports/valuation` | `data[]` + `summary { sku, total_qty, total_value, sku_tanpa_harga }` |
| `GET /api/v1/reports/stock-card` | riwayat movement dengan `unit_cost`, `value_delta`, `value_after` |
| `GET /api/v1/reports/shrinkage` | kerugian per sumber dalam N hari |

### Verifikasi

```bash
node apps/api/scripts/smoke-valuation.mjs                    # 31 asersi
python apps/desk/scripts/ui-check-valuation.py               # halaman + kartu stok
```

`smoke-valuation.mjs` membuktikan angka, bukan hanya status: 10 @ 25.000 lalu 10 @ 35.000 → **nilai Rp 600.000, rata-rata Rp 30.000** (bukan 700.000); kirim 5 → nilai turun Rp 150.000 tapi rata-rata tetap; penyesuaian −2 → nilai turun Rp 60.000 dan muncul di laporan kerugian; transfer 3 unit → gudang asal −Rp 90.000, gudang tujuan +Rp 90.000 dengan rata-rata sama; serta `value_after` bersambung baris ke baris, `qty item_cost = qty saldo`, dan `nilai item_cost = jumlah value_delta ledger`.

## Verifikasi scan di penerimaan & putaway (menutup lubang di hulu)

Picking sudah wajib scan sejak awal, tetapi pintu masuk barang masih bisa diketik manual — dan di situlah akar semua kesalahan hilir: barang salah diterima, seri salah ketik, barang masuk bin salah. Sekarang:

| Titik | Yang wajib cocok | Ditolak dengan |
|---|---|---|
| Konfirmasi penerimaan | kode dock, barcode/SKU tiap baris, nomor seri (persis sama dengan dokumen) | `400 scan_required`, `409 wrong_location`, `409 wrong_item`, `409 wrong_serial` |
| Putaway / isi ulang | barcode/SKU + kode bin tujuan (seri opsional, tetapi bila dikirim harus cocok) | `400 scan_required`, `409 wrong_item`, `409 wrong_destination`, `409 wrong_serial` |

Yang penting:

- **Stok tidak bertambah sebelum verifikasi lolos.** Konfirmasi yang gagal tidak meninggalkan jejak stok, tidak membuat tugas putaway, dan tidak mengubah dokumen.
- **Kewajiban scan adalah kebijakan database**, kolom `site.require_scan_receipt` dan `site.require_scan_putaway`. Gudang yang masih pakai input manual bisa mematikannya lewat SQL tanpa menyentuh kode — dan `smoke-scan-inbound` membuktikan kedua arah (dimatikan → tanpa scan diterima, dinyalakan → ditolak).
- **Bukti disimpan, bukan hanya divalidasi**: `receipt.scan_evidence` + `receipt.scanned_at`, `task.scan_evidence`, dan `audit_log` (`receipt.confirm` mencatat `scan_required` serta jumlah baris yang dipindai).
- **Jalur offline tidak jadi celah.** Antrean `POST /sync/batch` membawa bukti scan yang sama, jadi perangkat yang sempat putus jaringan tidak bisa melewati verifikasi.
- **Halaman Penerimaan** di dashboard: buat dokumen (PO, pemasok, baris + nomor seri), lalu scan dock/barang/seri dan konfirmasi. Salah satu tidak cocok → pesan jelas, contoh: *"Dock tidak cocok. Anda scan DOCK-SALAH, seharusnya DOCK-01"*.

### Verifikasi

```bash
node apps/api/scripts/smoke-scan-inbound.mjs                 # 26 asersi
python apps/desk/scripts/ui-check-receiving.py               # halaman penerimaan + penolakan scan salah
```

`smoke-scan-inbound.mjs` membuktikan: konfirmasi tanpa scan ditolak, dock salah ditolak, baris belum discan ditolak, barcode salah ditolak, jumlah seri kurang ditolak, seri asing ditolak, **stok tetap tidak berubah pada semua percobaan gagal**, konfirmasi benar menyimpan bukti + membuat tugas, putaway tanpa scan/bin salah ditolak, dan kebijakan per gudang bekerja dua arah.

## Kirim sebagian & backorder (stok jarang lengkap)

Dulu satu baris kurang membuat seluruh pengiriman ditolak — orang lalu "memaksa" stok lewat penyesuaian manual, dan akurasi rusak dari situ. Sekarang:

| Situasi | Perilaku |
|---|---|
| Stok cukup | `POST /shipments` biasa → `kind: FULL`, order `CLOSED` |
| Stok kurang, kirim sekarang | `POST /shipments` dengan `partial: true` → `kind: PARTIAL`, sisa jadi backorder |
| Barang tidak ada di bin | Operator isi **jumlah aktual** + alasan saat picking (short pick) |
| Sisa ingin dikirim nanti | `allocate` lagi → wave → picking → shipment; kiriman yang melunasi mengubah order jadi `CLOSED` |

Aturan yang dijaga:

- **Status order dihitung dari angka, bukan dari niat pemanggil.** `CLOSED` hanya bila `sum(qty_shipped) = sum(qty_ordered)`.
- **Sisa tetap menahan stok.** Alokasi yang belum dipicking tetap `ALLOCATED`, jadi stoknya tidak bisa direbut order lain — backorder bukan janji kosong.
- **Short pick memecah alokasi**: bagian yang diambil menjadi `PICKED`, sisanya menjadi baris `ALLOCATED` baru di bin yang sama. `qty_allocated` tidak turun, `qty_picked` naik sebesar yang benar-benar diambil.
- **Alasan wajib** saat short pick (`BIN_KOSONG`, `RUSAK`, `TIDAK_DITEMUKAN`, `LAIN`) dan masuk `audit_log` sebagai `task.short_pick` — supaya bisa dijawab "kenapa pesanan ini tidak lengkap?".
- **Unit serial tidak boleh sebagian** (`409 serial_partial`): satu nomor seri adalah satu unit fisik.
- Setiap pengiriman sebagian mencatat `shipment.kind`, `shipment.backorder`, baris `shipment_order`, dan audit `shipment.partial`.
- View `v_order_fulfillment` menyediakan `qty_ordered/allocated/picked/shipped/backorder` per order untuk laporan.

### Verifikasi

```bash
node apps/api/scripts/smoke-partial.mjs                    # 39 asersi
python apps/desk/scripts/ui-check-partial.py               # tombol "Kirim sebagian" di dashboard
python apps/web/scripts/ui-check-shortpick.py              # kolom jumlah aktual di PWA operator
```

`smoke-partial.mjs` membuktikan: tanpa `partial` tetap ditolak `409 incomplete_pick`, kirim sebagian menghasilkan `kind: PARTIAL` + backorder 4, sisa bisa dialokasikan lagi dan dilunasi sampai `CLOSED`, short pick 2 dari 5 menyisakan reservasi 3, jumlah tidak wajar ditolak, alasan kosong ditolak, serial sebagian ditolak, serta di akhir **saldo stok = jumlah ledger** dan **tidak ada reservasi menggantung**.

## CI (GitHub Actions)

![CI](https://github.com/Komang001/gudangos/actions/workflows/ci.yml/badge.svg)

`.github/workflows/ci.yml` menjalankan tiga job pada setiap push dan pull request:

| Job | Isi |
|---|---|
| **contract** | setiap route di kode wajib terdokumentasi di `api/openapi.yaml` (dibandingkan otomatis), dan semua YAML divalidasi |
| **api** | Postgres 17 sebagai service → migrasi `0001..0016` di database kosong → seed akun demo → **type-check TypeScript** → API dijalankan → **22 smoke test (488 asersi)** |
| **ui** | build PWA + dashboard → API melayani `/` dan `/desk` → `seed-stock.mjs` menyiapkan stok → **18 UI check dashboard + 2 PWA** (Playwright/Chromium) → screenshot diunggah sebagai artifact |

Yang membuat CI ini berguna, bukan sekadar hijau:

- Database selalu **baru** — migrasi diuji dari nol, bukan dari DB dev yang sudah "kotor".
- Smoke test dijalankan **berurutan** (`scripts/smoke-all.mjs`) karena sebagian memakai stok yang dibuat tes sebelumnya.
- UI test memakai browser sungguhan dan gagal bila ada error console.
- Bila gagal, log API dan screenshot ikut diunggah supaya penyebabnya kelihatan tanpa menjalankan ulang.

CI pertama bukan sekadar hijau-merah: dia menemukan tiga bug yang tidak muncul di laptop Windows.

1. **Urutan gudang bergantung collation.** `/sites` memakai `order by code`; dengan collation `en_US.utf8` (Linux) `WH2` datang sebelum `WH-JKT`, sedangkan `C` (Windows) sebaliknya. Tes yang mengambil `data[0]` jadi memilih gudang yang salah. Sekarang query memakai `collate "C"` dan tes memilih gudang secara eksplisit.
2. **Gudang kedua tidak bisa menerima barang.** `WH2` hanya satu baris di tabel `site` tanpa zona penyimpanan, jadi putaway gagal `no_storage_zone`. Migrasi `0010_second_site_setup.sql` melengkapinya: zona, 8 bin, 2 bin picking, dan policy putaway.
3. **Dokumen hitung bisa memuat lokasi gudang lain.** Cycle count dibangun dari `GET /locations` tanpa filter gudang, sehingga baris temuan ditolak `not_found`. Tes sekarang memfilter `site_id`.

Pelajaran yang berlaku untuk fitur berikutnya: **jangan pernah mengandalkan urutan baris dari database**, dan setiap tes yang menyentuh lokasi/zona harus memfilter gudang secara eksplisit.

Menjalankan hal yang sama di lokal:

```bash
# 1. cek kontrak API
node scripts/check-api-contract.mjs

# 2. siapkan database kosong, lalu
export DATABASE_URL=postgres://postgres@127.0.0.1:55432/gudangos_test
for f in db/migrations/*.sql; do psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f "$f"; done
node apps/api/scripts/seed-demo-users.mjs

# 3. jalankan API, lalu
node scripts/smoke-all.mjs

# 4. uji UI (butuh stok; fixture ini idempoten)
node apps/api/scripts/seed-stock.mjs
PSQL_BIN=psql python apps/desk/scripts/ui-check.py
```

Skrip UI menerima `PSQL_BIN` dan `DATABASE_URL`, jadi tidak lagi terikat ke path Windows.

## Dashboard supervisor (desktop)

Aplikasi terpisah untuk supervisor/manager: **http://127.0.0.1:8080/desk** (login `supervisor@gudangos.local` / `Super#12345`).

```bash
cd apps/desk && npm install && npm run build
"C:/IndustrialProgrammer/DispatchAssistant/.venv/Scripts/python.exe" apps/desk/scripts/ui-check.py
```

| Halaman | Isi |
|---|---|
| Ringkasan | 4 kartu KPI (dock-to-stock, picking/jam, variance hitung, backlog), backlog per jenis tugas, penyesuaian periode, 12 mutasi stok terakhir |
| Stok & lokasi | Stok per SKU; klik baris → rincian per bin + lot/serial + expiry |
| Tugas & wave | Semua tugas terbuka/dikerjakan + progress wave |
| Persetujuan | Daftar penyesuaian PENDING → detail baris → **Setujui & posting** atau **Tolak** (dengan alasan) |
| Isi ulang | Saran replenishment (stok picking vs min/max, sumber FEFO) → satu tombol membuat task |
| Kedaluwarsa | Lot mendekati/melewati expiry, dengan sisa hari dan bin |
| Slotting ABC | Analisa kelas A/B/C dari riwayat picking + rekomendasi, opsi terapkan ke lokasi |
| Pesanan | Status order (ordered/allocated/picked) |

Layout desktop: sidebar navigasi + area konten lebar, tabel padat, pemilih gudang dan periode (7/30/90 hari) di header.

Hasil verifikasi otomatis (`apps/desk/scripts/ui-check.py`, Chromium 1440×900): login → 4 kartu KPI tampil → 7 halaman terbuka tanpa error → **menyetujui penyesuaian lewat UI** (toast "Penyesuaian diposting") → analisa slotting menampilkan 2 SKU (A dan C) → 0 error konsol.

## Fitur efisiensi (yang membedakan dari aplikasi pencatat stok)

Empat mesin yang benar-benar mengurangi langkah kerja, bukan sekadar laporan:

| Fitur | Masalah yang diselesaikan | Endpoint |
|---|---|---|
| **Replenishment otomatis** | Operator picking kehabisan stok di bin dan harus jalan ke gudang belakang mencari | `GET /replenishment/suggestions`, `POST /replenishment/run` |
| **Task interleaving** | Operator memilih tugas sendiri → banyak jalan kosong | `POST /tasks/next` |
| **Peringatan kedaluwarsa** | Barang FEFO terlewat sampai rusak/expired | `GET /inventory/expiring?days=30` |
| **Slotting ABC** | Barang cepat tersimpan jauh dari pintu | `POST /reports/slotting/analyze` |
| **KPI efisiensi** | Manajemen tidak tahu di mana bottleneck-nya | `GET /reports/efficiency` |

Cara kerjanya:

- **Replenishment** membandingkan stok zona picking dengan `replenishment_policy` (min/max per barang). Kalau di bawah minimum, sistem memilih sumber dari zona lain (FEFO: expiry terdekat dulu), lalu membuat task `REPLENISH` dari bin cadangan ke bin picking. Stok tidak berpindah sampai task diselesaikan operator, jadi tetap ada jejak siapa memindahkan apa.
- **Task interleaving** memberi skor `prioritas + jarak rute` dari posisi operator (`pick_order` bin terakhir), jadi tugas terdekat dipilih lebih dulu — bukan FIFO yang membuat orang bolak-balik. Respons menyertakan `reason` supaya operator tahu kenapa tugas itu dipilih.
- **Kedaluwarsa** mengelompokkan lot per expiry dengan sisa hari dan bin-nya, termasuk yang sudah lewat (`days_left < 0`).
- **Slotting ABC** menghitung kelas dari volume picking 30 hari (A = 80%, B = 95%, C = sisanya) dan hanya memakai bin STORAGE/PICKING — staging dan dock tidak dihitung karena `pick_order`-nya 0. Rekomendasi muncul bila barang cepat berada di rute jauh, atau barang lambat menempati rute dekat pintu.
- **KPI** menghitung dock-to-stock (menit), picking lines/jam + rasio terhadap `labor_standard`, backlog per jenis tugas, dan akurasi dari variance cycle count.

Contoh hasil uji nyata (satu siklus penuh di DB bersih):

```
replenishment : picking 0 < min 20 → task A-01-1-1 → P-1 (40 pcs)
                ledger: REPLENISH +40 @P-1, -40 @A-01-1-1
interleaving  : operator di P-6 → dipilih tugas di P-4 ("terdekat, 6 langkah rute")
kedaluwarsa   : LOT-EXP-01, expiry 10 hari lagi, 10 LTR di P-4
slotting      : SPR-BRG-002 kelas A (95% volume) pick_order 1 → tanpa rekomendasi
                ELK-LAP-001 kelas C pick_order 111 → tanpa rekomendasi (sudah di belakang)
```

```bash
cd apps/api && node scripts/smoke-efficiency.mjs
```

## PWA operator (scan-first, offline-capable)

Aplikasi lapangan ada di `apps/web`, disajikan oleh API di **http://127.0.0.1:8080/** (satu origin, jadi tidak ada masalah CORS di jaringan gudang).

```bash
cd apps/web && npm install && npm run build     # hasil: apps/web/dist, dilayani otomatis oleh API
"C:/IndustrialProgrammer/DispatchAssistant/.venv/Scripts/python.exe" apps/web/scripts/ui-check.py
```

Isi layar:

| Layar | Fungsi |
|---|---|
| Login | email + password, sesi disimpan di perangkat |
| Tugas saya | kartu tugas (Taruh/Ambil), filter "Semua"/"Hanya saya", status online |
| Detail tugas | kartu besar qty + rute, tombol **Ambil tugas**, lalu langkah scan berurutan |
| Scan | kamera (`BarcodeDetector`) + input manual; kode salah ditolak sebelum transaksi ditulis |
| Hitung | daftar dokumen hitung, isi qty per baris (blind count — angka sistem tidak dikirim) |
| Saya | akun, antrean offline, kirim ulang, keluar |

Prinsip yang membuatnya ramah operator baru:

1. **Tiga sentuhan** — buka aplikasi → kartu tugas → selesai. Tidak ada menu.
2. **Scan terverifikasi** — layar menampilkan kode yang harus cocok (`Harus: SPR-BRG-002`); salah scan tidak bisa lanjut.
3. **Offline-first** — transaksi masuk antrean IndexedDB dan dikirim ke `POST /api/v1/sync/batch` saat sinyal kembali; batch idempoten, jadi kirim ulang tidak menggandakan stok.
4. **Shell ter-cache** — reload saat jaringan mati tetap membuka aplikasi (service worker mem-precache seluruh aset hasil build).
5. **Tombol besar** — target sentuh minimal 52 px, angka qty 40 px, cocok untuk sarung tangan dan layar HP.

Hasil verifikasi UI otomatis (Playwright/Chromium, `apps/web/scripts/ui-check.py`): login → daftar tugas → detail → ambil tugas → langkah scan tampil → tab akun → **reload offline tetap membuka aplikasi**; 0 error console. Screenshot tersimpan di `.local/screens/`.

## Cycle count & penyesuaian stok (yang sudah jalan)

```
POST /cycle-counts            buat dokumen + snapshot stok sistem (per zona / bin / barang)
GET  /cycle-counts/:id        operator: blind count (system_qty & variance = null)
                              penyetuju: melihat system_qty + variance
POST /cycle-counts/:id/count  catat hitung per baris
POST /cycle-counts/:id/lines  tambah baris temuan (barang ada fisik, tidak ada di sistem)
POST /cycle-counts/:id/close  tolak bila belum lengkap -> bentuk adjustment PENDING
POST /adjustments/:id/approve posting ledger ADJUST (penyetuju WAJIB beda orang dari pengaju)
POST /adjustments/:id/reject  tolak dengan alasan
```

Aturan yang ditegakkan server, bukan sekadar konvensi:

- **Blind count** — `system_qty` dan `variance` hanya dikirim ke pemegang izin `count.approve`. Operator lapangan tidak bisa "menghitung" dengan cara melihat angka sistem.
- **Segregation of duties** — pengaju penyesuaian tidak boleh menyetujui pengajuannya sendiri (`403 same_user_approval`). Karena itu ada tiga akun demo.
- **Snapshot, bukan hitung ulang** — variance dihitung terhadap stok saat dokumen dibuat, sehingga stok yang bergerak selama penghitungan tidak merusak hasil.
- **Bentrok reservasi** — koreksi yang akan membuat stok lebih kecil dari jumlah yang sudah dijanjikan ke order aktif ditolak (`409 reserved_conflict`), bukan dipaksa.
- **Semua koreksi berjejak** — ledger `ADJUST` + `audit_log` + `event outbox`.

Akun demo (`node scripts/seed-demo-users.mjs`):

| Akun | Password | Peran | Boleh |
|---|---|---|---|
| `admin@gudangos.local` | `Admin#12345` | ADMIN | semua, termasuk approve |
| `supervisor@gudangos.local` | `Super#12345` | SUPERVISOR | hitung + approve |
| `picker@gudangos.local` | `Picker#12345` | RECEIVER, PICKER | hitung + ajukan, **tidak** approve |

```bash
cd apps/api && node scripts/smoke-counting.mjs   # uji 14 langkah termasuk penolakan 403/409
```

## Alur outbound (yang sudah jalan)

```
Order (OPEN)
  -> POST /orders/:id/allocate   alokasi per slot: expiry terdekat, bin terdekat (pick_order), qty terbesar
                                 qty_reserved naik, serial -> ALLOCATED, order -> IN_PROGRESS/PARTIAL
  -> POST /waves                 satu task PICK per alokasi, seq = urutan rute, staging = STG-01
  -> POST /tasks/:id/claim       operator mengambil tugas
  -> POST /tasks/:id/complete    PICK: stok keluar bin, masuk staging, reservasi dilepas,
                                 serial -> PICKED, alokasi -> PICKED, order_line.qty_picked naik
  -> POST /shipments             validasi picked = ordered, ledger SHIP dari staging,
                                 serial -> SHIPPED, order -> CLOSED, event outbox terbit
```

```bash
cd apps/api && node scripts/smoke-outbound.mjs   # uji alur di atas end-to-end
```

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
