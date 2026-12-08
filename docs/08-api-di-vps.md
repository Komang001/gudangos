# API di VPS — supaya situs tetap hidup walau laptop mati

Masalah yang diselesaikan: selama API menumpang laptop lewat tunnel, setiap laptop tidur
situsnya mati dan alamat API berubah. Di VPS, API hidup 24 jam dengan alamat tetap.

```
HP / laptop mana pun ──► GitHub Pages (UI, HTTPS)
                              │ fetch + Bearer token
                              ▼
                        VPS: Caddy (HTTPS) ──► container API
                              │
                              ▼
                        PostgreSQL (container di VPS ini)
```

## Yang perlu disewa

VPS terkecil sudah cukup: **1 vCPU / 1–2 GB RAM / 20 GB disk**, Ubuntu 24.04.
Kisaran Rp 60–100 ribu/bulan (Hetzner, Contabo, IDCloudHost, Biznet Gio, Rumahweb VPS).
API ini ringan: tanpa beban, pemakaian RAM ±120 MB.

Alternatif gratis: **Azure for Students** (USD 100, tanpa kartu, email kampus) atau
**Oracle Always Free** (kartu untuk verifikasi, kapasitas ARM sering penuh).

## Langkah pemasangan (≈15 menit)

### 1. Masuk ke VPS

```bash
ssh root@<IP-VPS>
```

### 2. Pasang Docker

```bash
curl -fsSL https://get.docker.com | sh
```

### 3. Ambil berkas dari repo

```bash
apt-get install -y git
git clone https://github.com/Komang001/gudangos.git
cd gudangos/deploy/vps
```

### 4. Isi konfigurasi

```bash
cp .env.example .env
nano .env
```

Yang wajib diubah:

| Variabel | Isi |
|---|---|
| `DOMAIN` | `<IP-VPS>.sslip.io` — tanpa membeli domain, sertifikat HTTPS tetap terbit |
| `DATABASE_URL` | **biarkan kosong** → Postgres berjalan di VPS ini (tanpa akun tambahan) |
| `DB_PASSWORD` | sandi database, isi dengan kata sandi acak |
| `JWT_SECRET` | 64 karakter acak |
| `CORS_ORIGINS` | `https://komang001.github.io` |

### 5. Jalankan

```bash
docker compose up -d
docker compose logs -f api
```

Tunggu sampai muncul:

```
[boot] migrasi database
[boot] akun demo
[boot] API sehat di port 8080
```

Cek dari luar:

```bash
curl https://<DOMAIN>/health
# {"status":"ok","db":"up",...}
```

### 6. Arahkan UI ke API baru

Di GitHub repo:

1. **Settings → Secrets and variables → Actions → Variables** → ubah `API_BASE`
   menjadi `https://<DOMAIN>`
2. Tab **Actions → Terbitkan UI (GitHub Pages) → Run workflow**

Setelah ±1 menit, situs memakai API VPS. Laptop boleh dimatikan.

## Memindahkan data dari laptop (kalau sudah ada isinya)

```powershell
# di laptop
.local\pgsql\bin\pg_dump.exe -h 127.0.0.1 -p 55432 -U postgres -Fc gudangos > gudangos.dump
```

lalu unggah dan pulihkan:

```bash
# di VPS
psql "$DATABASE_URL" -c "select 1"          # pastikan Neon bisa dijangkau
pg_restore --clean --if-exists -d "$DATABASE_URL" gudangos.dump
```

Setelah restore, ubah `SEED_DEMO=0` di `.env` dan `docker compose up -d` lagi.

## Perawatan rutin

| Kapan | Perintah | Tujuan |
|---|---|---|
| Setiap kali ada fitur baru di-push | `docker compose pull && docker compose up -d` | ambil image terbaru dari GHCR |
| Sebulan sekali | `docker image prune -f` | buang image lama |
| Setelah mengubah `.env` | `docker compose up -d` | terapkan variabel baru |
| Melihat masalah | `docker compose logs --tail=100 api` | log API |

Backup: karena database di Neon, yang perlu dicadangkan adalah **Neon** (Neon punya fitur
*restore* / PITR di paket berbayar; di paket gratis, lakukan `pg_dump` berkala ke R2/Drive).
Hasil backup di dalam container **tidak** disarankan — disk container bisa hilang saat
`docker compose up` dengan image baru.

## Kalau belum mau menyewa VPS

Alternatif sementara yang tetap "tanpa laptop": jalankan API di **Azure for Students**
(container apps, skala ke nol, gratis dalam kredit) — image yang sama dipakai:

```
ghcr.io/komang001/gudangos:latest
```

Dengan begitu UI tetap di GitHub Pages dan hanya `API_BASE` yang berubah.
