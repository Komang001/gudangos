import Fastify from 'fastify';
import { pool } from './db.ts';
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

// PWA operator: dilayani dari origin yang sama supaya tidak ada masalah CORS/preflight di lapangan.
app.register(staticRoutes);

app.setNotFoundHandler((req, reply) =>
  reply.status(404).send({ error: { code: 'not_found', message: `Rute ${req.method} ${req.url} tidak ada` } }),
);

app.setErrorHandler((err, _req, reply) => {
  const status = (err as { statusCode?: number }).statusCode ?? 500;
  reply.status(status).send({ error: { code: 'unhandled', message: err.message } });
});

const port = Number(process.env.PORT ?? 8080);
const host = process.env.HOST ?? '127.0.0.1';

app
  .listen({ port, host })
  .then(() => app.log.info(`GudangOS API siap di http://${host}:${port}`))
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
