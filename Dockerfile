# GudangOS — satu container, dua antarmuka.
#
#   /       PWA operator (HP, scan kamera)   -> butuh HTTPS di luar localhost
#   /desk   dashboard supervisor (desktop)
#   /api/v1 API (Fastify + PostgreSQL)
#
# Dibangun dua tahap supaya image akhir tidak membawa devDependencies atau toolchain Vite.

# ---------------------------------------------------------------- 1. frontend --
FROM node:24-bookworm-slim AS build
WORKDIR /app

COPY apps/desk/package.json apps/desk/package-lock.json apps/desk/
RUN cd apps/desk && npm ci --no-audit --no-fund
COPY apps/desk apps/desk
RUN cd apps/desk && npm run build

COPY apps/web/package.json apps/web/package-lock.json apps/web/
RUN cd apps/web && npm ci --no-audit --no-fund
COPY apps/web apps/web
RUN cd apps/web && npm run build

# ----------------------------------------------------------------- 2. runtime --
FROM node:24-bookworm-slim

# postgresql-client: `pg_dump` dipakai fitur backup. Tanpa ini, backup gagal di Linux.
# curl: dipakai entrypoint untuk menunggu /health dan oleh healthcheck platform.
RUN apt-get update \
 && apt-get install -y --no-install-recommends postgresql-client curl \
 && rm -rf /var/lib/apt/lists/*

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=8080 \
    UV_THREADPOOL_SIZE=8

WORKDIR /app

COPY apps/api/package.json apps/api/package-lock.json apps/api/
RUN cd apps/api && npm ci --omit=dev --no-audit --no-fund

COPY apps/api apps/api
COPY db db
COPY scripts/migrate.mjs scripts/env.mjs scripts/docker-entrypoint.sh scripts/

COPY --from=build /app/apps/desk/dist apps/desk/dist
COPY --from=build /app/apps/web/dist apps/web/dist

# jalan sebagai pengguna biasa, bukan root
RUN useradd -m -u 10001 app \
 && mkdir -p /app/.local/backup /app/.local/logs \
 && chown -R app:app /app/.local
USER app

EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=40s --retries=3 \
  CMD curl -fsS "http://127.0.0.1:${PORT}/health" > /dev/null || exit 1

CMD ["sh", "scripts/docker-entrypoint.sh"]
