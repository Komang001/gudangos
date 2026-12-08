# Deploy ke internet (tanpa bergantung laptop)

Panduan ini memasang GudangOS sebagai **satu layanan web** yang bisa dibuka dari mana saja:

```
https://<alamat-anda>/       → PWA operator (HP)
https://<alamat-anda>/desk   → dashboard supervisor (desktop/tablet)
https://<alamat-anda>/health → status
```

Satu container, satu alamat. Yang perlu disediakan: **hosting yang menjalankan Docker** dan
**PostgreSQL**. Keduanya punya jalur gratis.

---

## 1. Yang disiapkan sekali

### a. PostgreSQL

> **Catatan (Des 2026):** Neon dan Supabase kini meminta metode pembayaran pada pendaftaran,
> jadi keduanya tidak lagi bisa disebut "gratis tanpa kartu". Kalau tetap ingin memakai layanan
> database, isi kartu; kalau tidak, **jalankan Postgres di VPS yang sama** — lihat
> [08-api-di-vps.md](08-api-di-vps.md), di sana database sudah termasuk dalam docker compose.

Kalau memakai layanan database eksternal:

1. Daftar di <https://neon.tech>, buat project, region **Singapore**.
2. Salin connection string. Bentuknya:

```
postgresql://user:password@ep-xxx.ap-southeast-1.aws.neon.tech/neondb?sslmode=require
```

`?sslmode=require` **wajib** — tanpa itu koneksi ditolak.

### b. Rahasia JWT

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

Simpan hasilnya; dipakai sebagai `JWT_SECRET`. Jangan pakai nilai contoh.

---

## 2. Deploy (pilih satu)

### Opsi A — Render (paling sederhana)

1. Daftar <https://render.com> dengan akun GitHub.
2. **New → Web Service** → pilih repo `gudangos`.
3. Language: **Docker**. Branch `master`. Instance type: **Free**.
4. Isi environment:

| Variabel | Nilai |
|---|---|
| `DATABASE_URL` | connection string Neon di atas |
| `JWT_SECRET` | hasil langkah 1b |
| `SEED_DEMO` | `1` (isi data demo selama database masih kosong) |

5. Deploy. Setelah selesai, Render memberi alamat `https://gudangos-xxxx.onrender.com`.
6. Buka `…/desk`, masuk `admin@gudangos.local` / `Admin#12345`.

Catatan tier gratis Render: layanan **tidur setelah 15 menit** tanpa kunjungan; permintaan
pertama setelah tidur butuh 30–60 detik. Untuk demo dan review itu wajar; untuk shift gudang
jangan.

### Opsi B — Koyeb

Sama seperti Render: hubungkan GitHub, pilih **Dockerfile**, set ketiga variabel di atas,
pilih instance **Free** (RAM 512 MB). Koyeb memberi HTTPS otomatis.

### Opsi C — Google Cloud Run

```bash
gcloud builds submit --tag gcr.io/$PROJECT/gudangos
gcloud run deploy gudangos --image gcr.io/$PROJECT/gudangos \
  --port 8080 --allow-unauthenticated \
  --set-env-vars DATABASE_URL="<neon>",JWT_SECRET="<rahasia>",SEED_DEMO=1
```

Cloud Run memberi URL HTTPS tetap dan hanya menagih saat ada permintaan (dalam batas gratis
bulanan). Cold start beberapa detik, jauh lebih nyaman daripada Render.

---

## 3. Apa yang terjadi saat container pertama kali hidup

`scripts/docker-entrypoint.sh` menjalankan urutan berikut, dan ini bisa Anda baca sendiri:

1. **Migrasi** — semua `db/migrations/*.sql` diterapkan berurutan, dicatat di tabel
   `schema_migration`. Deploy ulang tidak mengulang berkas yang sama.
2. **Akun demo** — empat akun (admin/supervisor/picker/reviewer) dibuat di database.
3. **Server dijalankan**, ditunggu sampai `/health` menjawab.
4. **Data demo** — hanya kalau tabel `item` masih kosong: 25 barang, zona/bin, saldo awal,
   pesanan, dan penyesuaian yang menunggu persetujuan. Tanpa ini, reviewer melihat layar kosong.

Matikan pengisian demo dengan `SEED_DEMO=0` (mis. setelah Anda mulai memasukkan data sendiri).

---

## 4. Wajib sebelum dipakai sungguhan

| Hal | Kenapa |
|---|---|
| Ganti sandi empat akun demo | sandinya tertulis di dokumen dan repo |
| `SEED_DEMO=0` | jangan biarkan data contoh masuk ke database kerja |
| Naikkan tier (bukan gratis) | tier gratis tidur, disknya sementara, dan Postgres gratis bisa di-pause |
| Backup ke luar penyedia | disk container **hilang saat redeploy**; di server gratis tidak ada backup yang bisa diandalkan |
| Pantau `/health` dari luar (uptime monitor gratis) | tahu kalau layanan tidur atau mati |

Di server gratis, fitur **backup bawaan GudangOS tetap berjalan tetapi tidak berguna** — hasilnya
ditulis ke disk container yang lenyap saat redeploy. Jangan mengandalkannya.

---

## 5. Memindahkan data dari laptop ke server (nanti)

```bash
# di laptop
.local/pgsql/bin/pg_dump.exe -h 127.0.0.1 -p 55432 -U postgres -Fc gudangos > gudangos.dump

# di server / mesin yang bisa menjangkau Neon
pg_restore --clean --if-exists -d "$DATABASE_URL" gudangos.dump
node scripts/migrate.mjs          # pastikan catatan migrasi ikut sinkron
```

Setelah restore, **jangan** jalankan `SEED_DEMO=1` lagi.

---

## 6. Kalau hanya ingin ditunjukkan sebentar

Tunnel dari laptop sudah tersedia dan gratis:

```bash
powershell -ExecutionPolicy Bypass -File scripts\share-tunnel.ps1
```

Bedanya: alamatnya bergantung laptop menyala, dan berubah setiap tunnel dijalankan ulang.
Untuk "cukup terdeploy dan bisa dilihat orang", tunnel lebih cepat; untuk alamat tetap,
gunakan salah satu opsi di atas.
