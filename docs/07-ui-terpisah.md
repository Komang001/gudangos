# UI dipisah dari API (seperti Biscuit)

Tujuan: **UI jalan sebagai situs biasa**, API di tempat lain. UI tidak lagi menumpang proses
API, sehingga bisa ditaruh di hosting statis gratis (GitHub Pages, Cloudflare Pages, Vercel)
sementara API ditempatkan di mana pun yang memungkinkan — termasuk sementara di laptop lewat
tunnel, lalu dipindah ke VPS/Azure tanpa mengubah UI lagi.

## Bentuknya

```
                    ┌──────────────────────────────┐
   HP operator ────► │  GitHub Pages (statis)       │
                    │  /            = PWA operator │
   Laptop sup. ────► │  /desk/       = dashboard    │
                    └──────────────┬───────────────┘
                                   │  fetch + Bearer token (HTTPS)
                                   │  CORS: origin Pages diizinkan
                                   ▼
                    ┌──────────────────────────────┐
                    │  API (Fastify, container)    │
                    │  /api/v1/...                 │
                    └──────────────┬───────────────┘
                                   │
                                   ▼
                    ┌──────────────────────────────┐
                    │  PostgreSQL (Neon / lokal)   │
                    └──────────────────────────────┘
```

Yang berubah di kode (sudah dikerjakan):

| Hal | Sebelum | Sesudah |
|---|---|---|
| Alamat API | selalu satu origin (`/api/v1/...`) | `VITE_API_BASE` — kosong = satu origin, diisi = API terpisah |
| Aset & service worker | path absolut `/...` | mengikuti `VITE_BASE` (Pages: `/<repo>/`) |
| CORS | tidak ada (tidak perlu) | `CORS_ORIGINS` berisi daftar origin UI |
| Autentikasi | Bearer token (tidak berubah) | tetap Bearer — tidak ada cookie, jadi CORS sederhana |

## Langkah menyalakan

### 1. API harus bisa diakses dari internet

Sementara (tanpa biaya, bergantung laptop):

```powershell
cd C:\IndustrialProgrammer\gudangos
powershell -ExecutionPolicy Bypass -File scripts\share-tunnel.ps1
# catat alamat https://xxxx.trycloudflare.com
```

Lalu izinkan origin UI di `apps/api/.env`:

```
CORS_ORIGINS=https://<user>.github.io
```

dan restart API (`node scripts/api-autostart.js --restart`).

### 2. Aktifkan Pages di repo

`Settings → Pages → Source: GitHub Actions`

### 3. Isi alamat API sebagai variable repo

`Settings → Secrets and variables → Actions → Variables → New repository variable`

```
Name : API_BASE
Value: https://xxxx.trycloudflare.com
```

Workflow **Terbitkan UI (GitHub Pages)** akan membangun dan menerbitkan UI. Tanpa `API_BASE`
deploy sengaja dilewati, supaya tidak ada situs yang terbuka tetapi tidak bisa login.

### 4. Buka hasilnya

```
https://<user>.github.io/<repo>/           ← PWA operator (HP)
https://<user>.github.io/<repo>/desk/      ← dashboard supervisor
```

Akun demo tetap sama: `admin@gudangos.local` / `Admin#12345`.

## Kalau API pindah tempat

Cukup ubah satu variable dan jalankan ulang workflow:

```
API_BASE = https://api.gudanganda.com
```

UI tidak perlu dibangun ulang secara manual, dan kode tidak berubah. Inilah keuntungan
memisahkan UI dari API: tempat API bisa berganti tanpa menyentuh aplikasi.

## Batasan yang harus disadari

| Hal | Kenapa |
|---|---|
| Alamat tunnel berubah setiap kali dijalankan | harus perbarui `API_BASE` + `CORS_ORIGINS` |
| Laptop harus menyala | tunnel bergantung proses di laptop; ini hanya untuk tahap "asal jalan" |
| Token disimpan di `localStorage` | di komputer bersama, ajarkan **Keluar** setelah selesai |
| Sandi demo tertulis di dokumen | ganti sebelum ada data sungguhan |
| Pages publik | siapa pun yang tahu URL bisa membuka halaman login (bukan data) |

## Nanti: API di tempat permanen

Ketika sudah siap, API tinggal dijalankan sebagai container:

```bash
docker run -d --name gudangos --restart unless-stopped -p 8080:8080 \
  -e DATABASE_URL="postgresql://...?sslmode=require" \
  -e JWT_SECRET=*** \
  -e CORS_ORIGINS=https://<user>.github.io \
  -e SEED_DEMO=1 \
  ghcr.io/komang001/gudangos:latest
```

Image-nya sudah diterbitkan otomatis setiap push ke `master` (lihat workflow
*Terbitkan image*), jadi di server tidak perlu membangun apa pun.

## Alternatif tercepat: Netlify Drop (tanpa build config)

Kalau tidak ingin menyambungkan repo, folder siap-unggah bisa dibuat di laptop:

```powershell
cd C:\IndustrialProgrammer\gudangos
$tun = "https://xxxx.trycloudflare.com"
$env:VITE_BASE="/"; $env:VITE_API_BASE=$tun; npm run --prefix apps/web build
$env:VITE_BASE="/desk/"; $env:VITE_API_BASE=$tun; npm run --prefix apps/desk build
rmdir /s /q site; mkdir site\desk
xcopy /e /i /y apps\web\dist site
xcopy /e /i /y apps\desk\dist site\desk
copy site\index.html site\404.html
copy site\desk\index.html site\desk\404.html
```

Lalu <https://app.netlify.com/drop> → login dengan **GitHub** → tarik folder `site` ke halaman itu.
Alamat `https://<acak>.netlify.app` langsung aktif. CORS sudah mengizinkan `*.netlify.app`, jadi
tidak perlu mengubah apa pun di sisi API.
