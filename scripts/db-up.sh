#!/usr/bin/env bash
# Start PostgreSQL portable (port 55432) bila belum jalan.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PGBIN="$ROOT/.local/pgsql/bin"
PGDATA="$ROOT/.local/pgdata"

if "$PGBIN/psql" -h 127.0.0.1 -p 55432 -U postgres -tAc "select 1" >/dev/null 2>&1; then
  echo "PostgreSQL sudah jalan di 127.0.0.1:55432"
  exit 0
fi

mkdir -p "$ROOT/.local/logs"
echo "Menjalankan PostgreSQL..."
exec "$PGBIN/postgres" -D "$PGDATA" -p 55432 -c listen_addresses=127.0.0.1 \
  > "$ROOT/.local/logs/postgres.log" 2>&1
