# Watchdog GudangOS - memulihkan situs otomatis saat API atau tunnel mati.
#
# Dijalankan Scheduled Task "GudangOS Watchdog" setiap 5 menit.
# Manual:
#   powershell -ExecutionPolicy Bypass -File C:\IndustrialProgrammer\gudangos\scripts\watchdog.ps1
#
# Urutan kerja (penting, jangan dibalik):
#   1. API lokal mati? nyalakan dulu. Tunnel menunjuk ke API ini, jadi selama API mati
#      alamat publik juga balas 502/530 - itu bukan berarti tunnelnya rusak.
#   2. Setelah API hidup, periksa alamat publik.
#   3. Kalau publik tetap mati -> pulihkan penuh lewat pulihkan-situs.ps1
#      (tunnel baru + API_BASE + Pages). Dibatasi 8 menit agar tidak menggantung.
#
# Pengaman:
#   - lock file: satu watchdog saja yang berjalan
#   - jeda 10 menit antar pemulihan penuh (hindari membanjiri GitHub Actions)
#   - log dipangkas otomatis (maks 400 baris)

$ErrorActionPreference = 'Continue'
$repo = Split-Path -Parent $PSScriptRoot
Set-Location $repo

$logDir = Join-Path $repo '.local\logs'
New-Item -ItemType Directory -Force -Path $logDir | Out-Null
$logFile = Join-Path $logDir 'watchdog.log'
$lockFile = Join-Path $repo '.local\watchdog.lock'
$jedaFile = Join-Path $repo '.local\watchdog-pulih-terakhir.txt'
$baseFile = Join-Path $repo '.local\api-base.txt'
$pulihOut = Join-Path $logDir 'pulihkan.out'

function Tulis($m) {
  $baris = "{0}  {1}" -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $m
  Add-Content -Path $logFile -Value $baris -Encoding utf8
  Write-Host $baris
}

function Sehat($url, $detik = 8) {
  try {
    $r = Invoke-WebRequest -Uri "$url/health" -TimeoutSec $detik -UseBasicParsing
    return ($r.StatusCode -eq 200)
  } catch { return $false }
}

function AlamatPublik {
  $hasil = $null
  if (Test-Path $baseFile) { $hasil = (Get-Content $baseFile -Raw).Trim() }
  if (-not $hasil) {
    try { $hasil = (gh variable get API_BASE 2>$null).Trim() } catch { $hasil = $null }
    if ($hasil) { Set-Content -Path $baseFile -Value $hasil -Encoding utf8 }
  }
  return $hasil
}

# --- pengaman: jangan berjalan ganda -----------------------------------------
if (Test-Path $lockFile) {
  $umur = (Get-Date) - (Get-Item $lockFile).LastWriteTime
  if ($umur.TotalMinutes -lt 15) { Tulis 'lewati: watchdog lain masih berjalan'; exit 0 }
  Remove-Item $lockFile -Force -ErrorAction SilentlyContinue
}
Set-Content -Path $lockFile -Value $PID -Encoding ascii

try {
  $apiBase = AlamatPublik
  $lokalSehat = Sehat 'http://127.0.0.1:8080'

  if (-not $lokalSehat) {
    Tulis 'masalah: API lokal mati - menyalakan'
    # lewat VBS yang sudah ada: node dijalankan hidden, tanpa jendela konsol
    Start-Process -FilePath 'wscript.exe' -ArgumentList (Join-Path $PSScriptRoot 'api-autostart.vbs') `
      -WorkingDirectory $repo -WindowStyle Hidden
    for ($i = 0; $i -lt 20; $i++) {
      Start-Sleep -Seconds 3
      if (Sehat 'http://127.0.0.1:8080' 5) { $lokalSehat = $true; break }
    }
    if ($lokalSehat) { Tulis 'API lokal hidup lagi' }
    else { Tulis 'API lokal masih mati setelah 60 detik' }
  }

  $publikSehat = $false
  if ($apiBase) { $publikSehat = Sehat $apiBase 12 }

  if ($lokalSehat -and $publikSehat) {
    Tulis "sehat: API lokal 200, publik 200 ($apiBase)"
    exit 0
  }

  if (-not $lokalSehat) {
    Tulis 'berhenti: API lokal tidak bisa dinyalakan, periksa .local\logs\api.log'
    exit 1
  }

  # API hidup tetapi publik mati -> tunnel memang bermasalah.
  Tulis "masalah: API publik mati ($apiBase) - tunnel perlu dibuat ulang"

  if (Test-Path $jedaFile) {
    $menit = ((Get-Date) - (Get-Item $jedaFile).LastWriteTime).TotalMinutes
    if ($menit -lt 10) {
      Tulis ("tunggu: pemulihan penuh terakhir {0:N0} menit lalu (jeda 10 menit)" -f $menit)
      exit 0
    }
  }

  Tulis 'menjalankan pulihkan-situs.ps1 (maks 8 menit)'
  $proses = Start-Process -FilePath 'powershell.exe' `
    -ArgumentList '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', (Join-Path $PSScriptRoot 'pulihkan-situs.ps1') `
    -WorkingDirectory $repo -WindowStyle Hidden -PassThru `
    -RedirectStandardOutput $pulihOut -RedirectStandardError "$pulihOut.err"
  $selesai = $proses.WaitForExit(480000)
  Set-Content -Path $jedaFile -Value (Get-Date -Format o) -Encoding ascii

  if (-not $selesai) {
    Stop-Process -Id $proses.Id -Force -ErrorAction SilentlyContinue
    Tulis 'gagal: pulihkan-situs.ps1 melewati 8 menit dan dihentikan'
    exit 1
  }

  if (Test-Path $pulihOut) {
    Get-Content $pulihOut | Select-Object -Last 6 | ForEach-Object { Tulis ('  ' + $_.Trim()) }
  }
  $proses.Refresh()
  $kode = if ($proses.HasExited) { $proses.ExitCode } else { "?" }
  Tulis "pulihkan selesai dengan kode $kode"

  $baru = (gh variable get API_BASE 2>$null).Trim()
  if ($baru) {
    Set-Content -Path $baseFile -Value $baru -Encoding utf8
    if (Sehat $baru 15) { Tulis "pulih: API publik sehat kembali ($baru)" }
    else { Tulis "pulih sebagian: $baru belum menjawab, cek log pulihkan.out" }
  }
}
finally {
  Remove-Item $lockFile -Force -ErrorAction SilentlyContinue
  if (Test-Path $logFile) {
    $isi = Get-Content $logFile
    if ($isi.Count -gt 400) { $isi | Select-Object -Last 400 | Set-Content $logFile -Encoding utf8 }
  }
}
