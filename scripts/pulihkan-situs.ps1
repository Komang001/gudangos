# Memulihkan situs setelah tunnel mati (laptop tidur / restart).
#
#   powershell -ExecutionPolicy Bypass -File C:\IndustrialProgrammer\gudangos\scripts\pulihkan-situs.ps1
#
# Yang dikerjakan, berurutan:
#   1. pastikan API hidup (kalau mati, dinyalakan lewat api-autostart.js)
#   2. matikan cloudflared lama, jalankan tunnel baru
#   3. baca alamat tunnel yang baru dari log
#   4. perbarui variable API_BASE di GitHub
#   5. jalankan workflow "Terbitkan UI (GitHub Pages)" supaya situs memakai alamat itu
#
# Kenapa perlu: tunnel gratis selalu memberi alamat baru, sedangkan situs menyimpan alamat
# lama. Tanpa langkah 4–5, halaman terbuka tetapi login gagal.

$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $PSScriptRoot
Set-Location $repo

function Info($m) { Write-Host "[pulihkan] $m" -ForegroundColor Cyan }
function Gagal($m) { Write-Host "[pulihkan] $m" -ForegroundColor Red; exit 1 }

# --- 1. API hidup? -------------------------------------------------------------
$hidup = $false
try {
  $h = Invoke-RestMethod -Uri 'http://127.0.0.1:8080/health' -TimeoutSec 5
  $hidup = ($h.status -eq 'ok')
} catch { $hidup = $false }

if (-not $hidup) {
  Info 'API mati - menyalakan'
  node scripts/api-autostart.js | Out-Null
  Start-Sleep -Seconds 8
  try { $hidup = ((Invoke-RestMethod -Uri 'http://127.0.0.1:8080/health' -TimeoutSec 8).status -eq 'ok') } catch { $hidup = $false }
  if (-not $hidup) { Gagal 'API tetap tidak menjawab - periksa .local\logs\api.log' }
}
Info 'API hidup (http://127.0.0.1:8080)'

# --- 2. tunnel baru ------------------------------------------------------------
Get-Process cloudflared -ErrorAction SilentlyContinue | Stop-Process -Force
Start-Sleep -Seconds 2

$log = Join-Path $repo '.local\bin\tunnel-terkini.log'
if (Test-Path $log) { Remove-Item $log -Force }

Info 'membuka tunnel (Cloudflare quick tunnel)'
Start-Process -FilePath (Join-Path $repo '.local\bin\cloudflared.exe') `
  -ArgumentList 'tunnel', '--url', 'http://127.0.0.1:8080', '--no-autoupdate', '--logfile', $log, '--loglevel', 'info' `
  -WindowStyle Hidden

# --- 3. tunggu alamat keluar di log -------------------------------------------
$url = $null
for ($i = 0; $i -lt 45; $i++) {
  Start-Sleep -Seconds 2
  if (-not (Test-Path $log)) { continue }
  $m = Select-String -Path $log -Pattern 'https://[a-z0-9-]+\.trycloudflare\.com' -AllMatches |
        Select-Object -Last 1
  if ($m) { $url = $m.Matches[0].Value; break }
}
if (-not $url) { Gagal 'alamat tunnel tidak muncul dalam 90 detik - periksa .local\bin\tunnel-terkini.log' }

# pastikan alamat benar-benar menjawab sebelum dipasang ke situs.
# DNS trycloudflare butuh beberapa detik untuk menyebar - jangan menyerah terlalu cepat.
Start-Sleep -Seconds 8
$sehat = $false
for ($i = 0; $i -lt 25; $i++) {
  try {
    $r = Invoke-WebRequest -Uri "$url/health" -TimeoutSec 10 -UseBasicParsing
    if ($r.StatusCode -eq 200) { $sehat = $true; break }
  } catch { Start-Sleep -Seconds 4 }
}
if (-not $sehat) { Gagal "tunnel terbentuk ($url) tetapi /health tidak menjawab" }
Info "tunnel sehat: $url"

# --- 4. variable GitHub --------------------------------------------------------
if (-not (Get-Command gh -ErrorAction SilentlyContinue)) {
  Write-Host ''
  Write-Host 'gh (GitHub CLI) tidak ada. Perbarui manual:' -ForegroundColor Yellow
  Write-Host "  Settings -> Secrets and variables -> Actions -> Variables -> API_BASE = $url"
  Write-Host '  lalu: Actions -> Terbitkan UI (GitHub Pages) -> Run workflow'
  exit 0
}

$terautentikasi = $false
try { gh auth status *> $null; $terautentikasi = ($LASTEXITCODE -eq 0) } catch { $terautentikasi = $false }

if (-not $terautentikasi) {
  Write-Host ''
  Write-Host 'gh belum login. Jalankan sekali: gh auth login' -ForegroundColor Yellow
  Write-Host "Setelah itu ulangi skrip ini. Alamat tunnel sekarang: $url"
  exit 0
}

Info 'memperbarui variable API_BASE'
gh variable set API_BASE --body $url | Out-Null
if ($LASTEXITCODE -ne 0) { Gagal 'gagal memperbarui API_BASE (cek hak akses repo)' }

Info 'menjalankan workflow Terbitkan UI'
gh workflow run 'Terbitkan UI (GitHub Pages)' --ref master | Out-Null
if ($LASTEXITCODE -ne 0) { Gagal 'gagal menjalankan workflow Pages' }

Write-Host ''
Write-Host '  Situs   : https://komang001.github.io/gudangos/' -ForegroundColor Green
Write-Host '  Dasbor  : https://komang001.github.io/gudangos/desk/' -ForegroundColor Green
Write-Host "  API     : $url" -ForegroundColor Green
Write-Host ''
Write-Host '  Tunggu sekitar 1 menit sampai workflow selesai, lalu buka situsnya.' -ForegroundColor Gray
Write-Host '  Kalau halaman lama masih terlihat: Ctrl+Shift+R.' -ForegroundColor Gray
