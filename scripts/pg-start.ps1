# =============================================================================
# GudangOS - start PostgreSQL portable dengan console TERSEMBUNYI.
#
# Kenapa Start-Process -WindowStyle Hidden (bukan spawn tanpa console):
#   postgres.exe adalah aplikasi console. Kalau postmaster dijalankan tanpa console,
#   SETIAP backend (tiap koneksi dari DBeaver/API) mengalokasikan console window baru
#   -> jendela hitam bermunculan. Dengan -WindowStyle Hidden, postmaster punya console
#   yang disembunyikan, dan semua backend mewarisinya -> tidak ada jendela sama sekali.
#
# Idempoten: kalau port sudah melayani koneksi, langsung keluar.
# =============================================================================
param(
    [switch]$Quiet
)

$ErrorActionPreference = 'Stop'
$Root   = 'C:\IndustrialProgrammer\gudangos'
$PGBIN  = Join-Path $Root '.local\pgsql\bin\postgres.exe'
$PGDATA = Join-Path $Root '.local\pgdata'
$Port   = 55432

function Test-PgPort {
    $client = New-Object Net.Sockets.TcpClient
    try { $client.Connect('127.0.0.1', $Port); $client.Close(); return $true }
    catch { return $false }
}

if (-not (Test-Path $PGBIN)) { Write-Output "GAGAL: $PGBIN tidak ada"; exit 1 }
if (-not (Test-Path (Join-Path $PGDATA 'PG_VERSION'))) { Write-Output "GAGAL: data dir tidak valid: $PGDATA"; exit 1 }

if (Test-PgPort) {
    if (-not $Quiet) { Write-Output "PostgreSQL sudah jalan di 127.0.0.1:$Port" }
    exit 0
}

$pgArgs = @(
    '-D', $PGDATA,
    '-p', "$Port",
    '-c', 'listen_addresses=127.0.0.1',
    '-c', 'logging_collector=on',
    '-c', 'log_directory=log',
    '-c', 'log_filename=postgres-%Y-%m-%d.log'
)

Start-Process -FilePath $PGBIN -ArgumentList $pgArgs -WindowStyle Hidden -WorkingDirectory $Root

for ($i = 0; $i -lt 60; $i++) {
    Start-Sleep -Milliseconds 500
    if (Test-PgPort) {
        if (-not $Quiet) { Write-Output "PostgreSQL siap di 127.0.0.1:$Port" }
        exit 0
    }
}

Write-Output "GAGAL: port $Port tidak siap dalam 30 detik. Cek $PGDATA\log\"
exit 1
