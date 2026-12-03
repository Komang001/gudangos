# Cetak alamat GudangOS yang bisa dibuka dari perangkat lain di jaringan yang sama.
#
#   powershell -ExecutionPolicy Bypass -File scripts\alamat.ps1
#
# IP laptop bisa berubah setiap pindah jaringan / reconnect Wi-Fi. Skrip ini memilih IP dari
# antarmuka yang dipakai untuk keluar ke internet (default route), bukan sembarang IP.

function IpUtama {
  $rute = Get-NetRoute -DestinationPrefix '0.0.0.0/0' |
    Sort-Object -Property RouteMetric, ifMetric |
    Select-Object -First 1
  if (-not $rute) { return $null }
  Get-NetIPAddress -AddressFamily IPv4 -InterfaceIndex $rute.InterfaceIndex |
    Where-Object { $_.IPAddress -notlike '127.*' -and $_.IPAddress -notlike '169.254.*' } |
    Select-Object -First 1
}

$utama = IpUtama
if (-not $utama) {
  Write-Host "Tidak menemukan IP LAN. Pastikan Wi-Fi/LAN tersambung." -ForegroundColor Red
  exit 1
}
$ip = $utama.IPAddress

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
Write-Host "  (antarmuka: $($utama.InterfaceAlias))" -ForegroundColor Gray
Write-Host ""
Write-Host "  Akun operator : picker@gudangos.local / Picker#12345" -ForegroundColor Gray
Write-Host "  Akun admin    : admin@gudangos.local  / Admin#12345" -ForegroundColor Gray

$lain = Get-NetIPAddress -AddressFamily IPv4 |
  Where-Object { $_.IPAddress -notlike '127.*' -and $_.IPAddress -notlike '169.254.*' -and $_.IPAddress -ne $ip }
if ($lain) {
  Write-Host ""
  Write-Host "  Alamat lain di laptop ini (kalau perangkat Anda ada di jaringan berbeda):" -ForegroundColor Gray
  foreach ($a in $lain) {
    Write-Host "    http://$($a.IPAddress):8080/   [$($a.InterfaceAlias)]" -ForegroundColor DarkGray
  }
}
Write-Host ""
