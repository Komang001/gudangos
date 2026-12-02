# Cetak alamat GudangOS yang bisa dibuka dari perangkat lain di jaringan yang sama.
#
#   powershell -ExecutionPolicy Bypass -File scripts\alamat.ps1
#
# Berguna karena IP laptop bisa berubah (DHCP) setiap kali pindah jaringan.

$ErrorActionPreference = 'SilentlyContinue'

$ip = Get-NetIPAddress -AddressFamily IPv4 |
  Where-Object { $_.IPAddress -notlike '127.*' -and $_.IPAddress -notlike '169.254.*' -and $_.PrefixOrigin -ne 'WellKnown' } |
  Sort-Object -Property SkipAsSource, InterfaceIndex |
  Select-Object -First 1 -ExpandProperty IPAddress

if (-not $ip) {
  Write-Host "Tidak menemukan IP LAN. Pastikan Wi-Fi/LAN tersambung." -ForegroundColor Red
  exit 1
}

$hidup = $false
try {
  $h = Invoke-RestMethod -Uri "http://127.0.0.1:8080/health" -TimeoutSec 4
  $hidup = ($h.status -eq 'ok')
} catch { $hidup = $false }

Write-Host ""
if ($hidup) {
  Write-Host "GudangOS hidup. Buka dari perangkat lain di jaringan yang sama:" -ForegroundColor Green
} else {
  Write-Host "API belum menjawab di laptop ini (jalankan: node scripts/api-autostart.js --restart)" -ForegroundColor Yellow
  Write-Host "Alamatnya nanti:" -ForegroundColor Gray
}
Write-Host ""
Write-Host "  Dashboard supervisor : http://$ip`:8080/desk" -ForegroundColor White
Write-Host "  Aplikasi operator    : http://$ip`:8080/" -ForegroundColor White
Write-Host ""
Write-Host "  Akun operator : picker@gudangos.local / Picker#12345" -ForegroundColor Gray
Write-Host "  Akun admin    : admin@gudangos.local  / Admin#12345" -ForegroundColor Gray
Write-Host ""
