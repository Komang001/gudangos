#!/usr/bin/env bash
# Reset database dari nol: drop -> migrate -> seed.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"   # psql adalah program native Windows: pakai path relatif, bukan /c/...
PGBIN="$ROOT/.local/pgsql/bin"
HOST=127.0.0.1
PORT=55432
DB=gudangos

if ! "$PGBIN/psql" -h "$HOST" -p "$PORT" -U postgres -tAc "select 1" >/dev/null 2>&1; then
  echo "PostgreSQL belum jalan. Jalankan dulu: bash scripts/db-up.sh" >&2
  exit 1
fi

echo "== drop & create $DB =="
"$PGBIN/psql" -h "$HOST" -p "$PORT" -U postgres -q \
  -c "select pg_terminate_backend(pid) from pg_stat_activity where datname = '$DB' and pid <> pg_backend_pid();" \
  -c "drop database if exists $DB;" \
  -c "create database $DB;"

echo "== migrate =="
for f in db/migrations/*.sql; do
  echo " - $(basename "$f")"
  "$PGBIN/psql" -h "$HOST" -p "$PORT" -U postgres -d "$DB" -q -v ON_ERROR_STOP=1 -f "$f"
done

echo "== ringkasan =="
"$PGBIN/psql" -h "$HOST" -p "$PORT" -U postgres -d "$DB" -tAc \
  "select (select count(*) from information_schema.tables where table_schema='public' and table_type='BASE TABLE') || ' tabel, ' ||
          (select count(*) from item) || ' item, ' ||
          (select count(*) from location) || ' lokasi, ' ||
          (select count(*) from permission) || ' permission';"
echo "Selesai. Buat akun admin: cd apps/api && node scripts/seed-admin.mjs"
