#!/bin/sh
# Titik masuk container (Docker / Cloud Run / Koyeb / Render).
#
# Urutannya penting:
#   1. migrasi  — skema harus ada sebelum aplikasi melayani apa pun
#   2. akun demo — dibuat di database langsung (tanpa lewat API yang belum hidup)
#   3. server   — dijalankan di latar, ditunggu sehat
#   4. data demo — hanya kalau database masih kosong, supaya reviewer tidak melihat layar kosong
#   5. tunggu   — proses utama tetap server, jadi sinyal stop dari platform diteruskan
set -eu

PORT="${PORT:-8080}"
export PORT
export HOST="${HOST:-0.0.0.0}"

echo "[boot] migrasi database"
node scripts/migrate.mjs

echo "[boot] akun demo"
node apps/api/scripts/seed-demo-users.mjs

echo "[boot] menjalankan API"
node apps/api/src/server.ts &
API_PID=$!

# diteruskan ke platform: SIGTERM harus sampai ke node, bukan berhenti di shell
trap 'kill -TERM "$API_PID" 2>/dev/null || true' TERM INT

sehat=0
i=0
while [ "$i" -lt 60 ]; do
  if curl -fsS "http://127.0.0.1:${PORT}/health" > /dev/null 2>&1; then
    sehat=1
    break
  fi
  i=$((i + 1))
  sleep 1
done

if [ "$sehat" != "1" ]; then
  echo "[boot] API tidak menjawab dalam 60 detik"
  exit 1
fi
echo "[boot] API sehat di port ${PORT}"

# Isi data demo hanya saat database benar-benar kosong. Tanpa penjagaan ini, setiap
# redeploy akan menambah dokumen demo baru dan angka di dashboard jadi tidak masuk akal.
if [ "${SEED_DEMO:-1}" = "1" ]; then
  jumlah=$(psql "$DATABASE_URL" -tAc "select count(*) from item" 2>/dev/null || echo "x")
  if [ "$jumlah" = "0" ]; then
    echo "[boot] database kosong — mengisi data demo"
    API_BASE="http://127.0.0.1:${PORT}" node apps/api/scripts/seed-stock.mjs || echo "[boot] seed-stock gagal (lanjut)"
    API_BASE="http://127.0.0.1:${PORT}" node apps/api/scripts/seed-demo.mjs || echo "[boot] seed-demo gagal (lanjut)"
  else
    echo "[boot] database sudah berisi ${jumlah} barang — data demo dilewati"
  fi
fi

wait "$API_PID"
