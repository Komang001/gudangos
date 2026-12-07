import Fastify from 'fastify';
import cors from '@fastify/cors';
import { pool } from './db.ts';
import { authenticate, assertSiteAccess } from './http.ts';
import { identityRoutes } from './modules/identity/routes.ts';
import { itemRoutes } from './modules/items/routes.ts';
import { inventoryRoutes } from './modules/inventory/routes.ts';
import { receiptRoutes } from './modules/receipts/routes.ts';
import { taskRoutes } from './modules/tasks/routes.ts';
import { siteRoutes } from './modules/sites/routes.ts';
import { orderRoutes } from './modules/orders/routes.ts';
import { waveRoutes, shipmentRoutes } from './modules/waves/routes.ts';
import { countingRoutes } from './modules/counting/routes.ts';
import { syncRoutes } from './modules/sync/routes.ts';
import { efficiencyRoutes } from './modules/efficiency/routes.ts';
import { rbacRoutes } from './modules/rbac/routes.ts';
import { userRoutes } from './modules/users/routes.ts';
import { masterDataRoutes } from './modules/masterdata/routes.ts';
import { labelRoutes } from './modules/labels/routes.ts';
import { transferRoutes } from './modules/transfers/routes.ts';
import { returnRoutes } from './modules/returns/routes.ts';
import { quarantineRoutes } from './modules/quarantine/routes.ts';
import { sessionRoutes } from './modules/sessions/routes.ts';
import { valuationRoutes } from './modules/valuation/routes.ts';
import { insightRoutes } from './modules/insights/routes.ts';
import { searchRoutes } from './modules/search/routes.ts';
import { importerRoutes } from './modules/importer/routes.ts';
import { auditRoutes } from './modules/audit/routes.ts';
import { allocationRoutes } from './modules/allocation/routes.ts';
import { exportRoutes } from './modules/exports/routes.ts';
import { adminRoutes } from './modules/admin/routes.ts';
import { notificationRoutes } from './modules/notifications/routes.ts';
import { startNotificationScheduler } from './modules/notifications/service.ts';
import { startMaintenance } from './maintenance/backup.ts';
import { staticRoutes } from './static.ts';

const app = Fastify({
  logger: { level: process.env.LOG_LEVEL ?? 'info' },
  bodyLimit: 5 * 1024 * 1024,
});

// CORS sederhana untuk PWA di port berbeda saat development.
app.addHook('onRequest', async (req, reply) => {
  reply.header('access-control-allow-origin', req.headers.origin ?? '*');
  reply.header('access-control-allow-headers', 'authorization,content-type');
  reply.header('access-control-allow-methods', 'GET,POST,PATCH,DELETE,OPTIONS');
  if (req.method === 'OPTIONS') return reply.status(204).send();
});

app.get('/health', async () => {
  const started = Date.now();
  const { rows } = await pool.query<{ ok: number }>('select 1 as ok');
  return {
    status: 'ok',
    db: rows[0]?.ok === 1 ? 'up' : 'down',
    latency_ms: Date.now() - started,
    version: '0.1.0',
    time: new Date().toISOString(),
  };
});

// Unggahan CSV dikirim sebagai body mentah (text/csv), bukan multipart.
app.addContentTypeParser('text/csv', { parseAs: 'string' }, (_req, body, done) => done(null, body));
app.addContentTypeParser('application/csv', { parseAs: 'string' }, (_req, body, done) => done(null, body));

// Cakupan per gudang: setiap request yang menyebut site_id (query atau body) diperiksa
// terhadap role pengguna. Pengguna dengan role global (site_id null) tetap boleh semua site.
app.addHook('preHandler', async (req) => {
  if (!req.headers.authorization) return;
  let ctx;
  try {
    ctx = await authenticate(req);
  } catch {
    return; // token tidak sah: biarkan route mengembalikan 401
  }
  const body = (req.body ?? {}) as { site_id?: string };
  const query = (req.query ?? {}) as { site_id?: string };
  const siteId = body.site_id ?? query.site_id;
  if (siteId) assertSiteAccess(ctx, siteId);
});

/**
 * CORS: dibutuhkan saat UI berdiri sendiri (GitHub Pages / Vercel) dan API di tempat lain.
 *
 * Aman memakai Bearer token di header (bukan cookie), sehingga tidak ada kredensial yang
 * ikut otomatis. `CORS_ORIGINS` diisi daftar origin yang diizinkan (pisah koma):
 *   CORS_ORIGINS=https://komang001.github.io,http://127.0.0.1:5174
 * Kosong = hanya origin yang sama (perilaku lama: API menyajikan UI-nya sendiri).
 */
const corsAsal = (process.env.CORS_ORIGINS ?? '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

/**
 * Origin yang diizinkan boleh ditulis persis (`https://komang001.github.io`) atau dengan
 * wildcard domain (`*.netlify.app`). Wildcard dipakai karena alamat situs statis gratis
 * (Netlify/Cloudflare Pages) berubah-ubah setiap project baru — menambahkannya satu per satu
 * berarti API harus di-restart setiap kali mencoba hosting baru.
 */
const cocok = (origin: string): boolean =>
  corsAsal.some((pola) => (pola.startsWith('*.') ? origin.endsWith(pola.slice(1)) : origin === pola));

await app.register(cors, {
  origin: corsAsal.length > 0 ? (origin, cb) => cb(null, !origin || cocok(origin)) : false,
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['authorization', 'content-type', 'if-none-match'],
  exposedHeaders: ['content-disposition'],
  maxAge: 600,
});

app.register(identityRoutes);
app.register(itemRoutes);
app.register(inventoryRoutes);
app.register(receiptRoutes);
app.register(taskRoutes);
app.register(siteRoutes);
app.register(orderRoutes);
app.register(waveRoutes);
app.register(shipmentRoutes);
app.register(countingRoutes);
app.register(syncRoutes);
app.register(efficiencyRoutes);
app.register(rbacRoutes);
app.register(userRoutes);
app.register(masterDataRoutes);
app.register(labelRoutes);
app.register(transferRoutes);
app.register(returnRoutes);
app.register(quarantineRoutes);
app.register(sessionRoutes);
app.register(valuationRoutes);
app.register(insightRoutes);
app.register(searchRoutes);
app.register(importerRoutes);
app.register(auditRoutes);
app.register(allocationRoutes);
app.register(exportRoutes);
app.register(adminRoutes);
app.register(notificationRoutes);

// PWA operator: dilayani dari origin yang sama supaya tidak ada masalah CORS/preflight di lapangan.
app.register(staticRoutes);

app.setNotFoundHandler((req, reply) =>
  reply.status(404).send({ error: { code: 'not_found', message: `Rute ${req.method} ${req.url} tidak ada` } }),
);

app.setErrorHandler((err, _req, reply) => {
  const e = err as { status?: number; statusCode?: number; code?: string; message?: string; details?: unknown };
  const status = e.status ?? e.statusCode ?? 500;
  // HttpError membawa kode sendiri (forbidden, site_forbidden, ...); jangan ditelan jadi 'unhandled'.
  const code = e.status || e.statusCode ? (e.code ?? 'error') : 'unhandled';
  reply.status(status).send({ error: { code, message: e.message ?? 'Kesalahan server', details: e.details } });
});

const port = Number(process.env.PORT ?? 8080);
const host = process.env.HOST ?? '127.0.0.1';

app
  .listen({ port, host })
  .then(() => {
    app.log.info(`GudangOS API siap di http://${host}:${port}`);
    // Penjadwal backup harian + bersih-bersih; hidup bersama API supaya tidak
    // bergantung pada Task Scheduler yang diblokir kebijakan mesin ini.
    startMaintenance();
    startNotificationScheduler();
  })
  .catch((err) => {
    app.log.error(err);
    process.exit(1);
  });

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, async () => {
    await app.close();
    await pool.end();
    process.exit(0);
  });
}
