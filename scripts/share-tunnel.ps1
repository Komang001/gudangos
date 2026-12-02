# Bagikan GudangOS untuk review — tanpa admin, tanpa ubah router.
#
#   powershell -ExecutionPolicy Bypass -File scripts\share-tunnel.ps1
#
# Skrip ini:
#   1. mengunduh cloudflared.exe sekali ke .local\bin (tidak perlu installer / hak admin)
#   2. menjalankan tunnel ke http://127.0.0.1:8080 (API + dashboard + PWA)
#   3. mencetak URL HTTPS publik yang bisa dibuka orang lain dari laptopnya
#
# Hentikan dengan Ctrl+C. Setelah dihentikan, URL langsung mati.
#
# Catatan penting:
#   - Laptop ini harus tetap menyala selama review berlangsung.
#   - Pakai database DEMO, bukan data kerja asli. Jalankan lebih dulu:
#       node apps/api/scripts/seed-demo.mjs
#   - Reviewer masuk lewat tombol "Masuk sebagai reviewer (hanya lihat)".

param(
  [int]$Port = 8080,
  [string]$Bin = "$PSScriptRoot\..\.local\bin"
)

$ErrorActionPreference = 'Stop'
$exe = Join-Path $Bin 'cloudflared.exe'
$log = Join-Path $Bin 'tunnel.log'

if (-not (Test-Path $Bin)) { New-Item -ItemType Directory -Path $Bin -Force | Out-Null }

# --- 1. pastikan API hidup
try {
  $health = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/health" -TimeoutSec 5
  if ($health.status -ne 'ok') { throw "status bukan ok" }
  Write-Host "[ok] API hidup di port $Port" -ForegroundColor Green
} catch {
  Write-Host "[x] API tidak menjawab di http://127.0.0.1:$Port" -ForegroundColor Red
  Write-Host "    Jalankan dulu: node scripts/api-autostart.js --restart" -ForegroundColor Yellow
  exit 1
}

# --- 2. unduh cloudflared bila belum ada
if (-not (Test-Path $exe)) {
  $url = 'https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-windows-amd64.exe'
  Write-Host "[..] mengunduh cloudflared (sekali saja, ±35 MB)..." -ForegroundColor Cyan
  Invoke-WebRequest -Uri $url -OutFile $exe -UseBasicParsing
  Write-Host "[ok] tersimpan: $exe" -ForegroundColor Green
}

# --- 3. jalankan tunnel
if (Test-Path $log) { Remove-Item $log -Force }
Write-Host "[..] membuka tunnel..." -ForegroundColor Cyan

$proc = Start-Process -FilePath $exe `
  -ArgumentList 'tunnel', '--url', "http://127.0.0.1:$Port", '--no-autoupdate' `
  -RedirectStandardError $log -RedirectStandardOutput (Join-Path $Bin 'tunnel.out.log') `
  -PassThru -WindowStyle Hidden

$publicUrl = $null
for ($i = 0; $i -lt 60; $i++) {
  Start-Sleep -Milliseconds 500
  if (Test-Path $log) {
    $isi = Get-Content $log -Raw
    $m = [regex]::Match($isi, 'https://[a-z0-9-]+\.trycloudflare\.com')
    if ($m.Success) { $publicUrl = $m.Value; break }
  }
  if ($proc.HasExited) { break }
}

if (-not $publicUrl) {
  Write-Host "[x] URL publik tidak muncul. Isi log terakhir:" -ForegroundColor Red
  if (Test-Path $log) { Get-Content $log -Tail 20 }
  if (-not $proc.HasExited) { $proc.Kill() }
  exit 1
}

Write-Host ""
Write-Host "  URL REVIEW (HTTPS, bisa dibuka dari mana saja):" -ForegroundColor Green
Write-Host "  $publicUrl" -ForegroundColor White
Write-Host ""
Write-Host "  Dashboard : $publicUrl/desk" -ForegroundColor Gray
Write-Host "  PWA       : $publicUrl/" -ForegroundColor Gray
Write-Host "  Reviewer  : tombol 'Masuk sebagai reviewer (hanya lihat)'" -ForegroundColor Gray
Write-Host ""
Write-Host "  Ctrl+C untuk menutup akses." -ForegroundColor Yellow

try {
  Wait-Process -Id $proc.Id
} finally {
  if (-not $proc.HasExited) { $proc.Kill() }
  Write-Host "[ok] tunnel ditutup, URL tidak berlaku lagi." -ForegroundColor Green
}
