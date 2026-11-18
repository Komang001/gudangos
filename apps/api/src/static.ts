import type { FastifyInstance } from 'fastify';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Menyajikan PWA operator dari origin yang sama dengan API.
 * Alasan: laptop/HP di gudang sering hanya punya satu jalur jaringan, dan satu origin
 * menghilangkan preflight CORS, mixed-content, serta masalah cookie/token.
 *
 * Tanpa dependency tambahan: cukup baca file dari disk + SPA fallback ke index.html.
 */
const here = path.dirname(fileURLToPath(import.meta.url));
const WEB_DIST = path.resolve(here, '..', '..', 'web', 'dist');

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.map': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
};

export async function staticRoutes(app: FastifyInstance) {
  const available = fs.existsSync(path.join(WEB_DIST, 'index.html'));

  app.get('/', async (_req, reply) => {
    if (!available) {
      return reply.status(503).type('text/html').send(
        `<!doctype html><html lang="id"><body style="font:16px system-ui;padding:24px">
           <h1>GudangOS</h1>
           <p>PWA operator belum dibangun. Jalankan:</p>
           <pre>cd apps/web &amp;&amp; npm install &amp;&amp; npm run build</pre>
           <p>API tetap bisa dipakai di <code>/api/v1</code>.</p>
           <p><a href="/app">Coba buka /app</a></p>
         </body></html>`,
      );
    }
    const html = fs.readFileSync(path.join(WEB_DIST, 'index.html'));
    return reply.type('text/html; charset=utf-8').header('cache-control', 'no-cache').send(html);
  });

  app.get('/*', async (req, reply) => {
    const urlPath = decodeURIComponent((req.params as { '*': string })['*'] ?? '');

    // Jangan pernah menyerobot rute API.
    if (urlPath.startsWith('api/')) {
      return reply.status(404).send({ error: { code: 'not_found', message: 'Rute API tidak ada' } });
    }

    if (!available) {
      return reply.status(503).send({ error: { code: 'web_not_built', message: 'PWA belum dibangun' } });
    }

    // Cegah path traversal: resolve lalu pastikan masih di dalam WEB_DIST.
    const candidate = path.resolve(WEB_DIST, urlPath);
    if (!candidate.startsWith(WEB_DIST)) {
      return reply.status(400).send({ error: { code: 'bad_path', message: 'Path tidak valid' } });
    }

    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      const ext = path.extname(candidate).toLowerCase();
      const hashed = /\.[0-9a-f]{8,}\./i.test(path.basename(candidate));
      reply.type(MIME[ext] ?? 'application/octet-stream');
      reply.header('cache-control', hashed ? 'public, max-age=31536000, immutable' : 'no-cache');
      return reply.send(fs.createReadStream(candidate));
    }

    // SPA fallback
    const html = fs.readFileSync(path.join(WEB_DIST, 'index.html'));
    return reply.type('text/html; charset=utf-8').header('cache-control', 'no-cache').send(html);
  });
}
