import type { FastifyInstance, FastifyReply } from 'fastify';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Menyajikan dua frontend dari origin yang sama dengan API:
 *   /       -> PWA operator (apps/web)   : HP, scan-first
 *   /desk   -> Dashboard supervisor      : desktop, tabel & persetujuan
 *
 * Satu origin menghilangkan preflight CORS, mixed-content, dan masalah token
 * di jaringan gudang yang sering cuma punya satu jalur.
 */
const here = path.dirname(fileURLToPath(import.meta.url));
const WEB_DIST = path.resolve(here, '..', '..', 'web', 'dist');
const DESK_DIST = path.resolve(here, '..', '..', 'desk', 'dist');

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

/** Kirim file statis dari `root`; null bila tidak ada. */
function sendFile(root: string, relPath: string, reply: FastifyReply): FastifyReply | null {
  const candidate = path.resolve(root, relPath);
  if (!candidate.startsWith(root)) {
    return reply.status(400).send({ error: { code: 'bad_path', message: 'Path tidak valid' } });
  }
  if (!fs.existsSync(candidate) || !fs.statSync(candidate).isFile()) return null;

  const ext = path.extname(candidate).toLowerCase();
  const hashed = /\.[0-9a-f]{8,}\./i.test(path.basename(candidate));
  reply.type(MIME[ext] ?? 'application/octet-stream');
  reply.header('cache-control', hashed ? 'public, max-age=31536000, immutable' : 'no-cache');
  return reply.send(fs.createReadStream(candidate));
}

function sendIndex(root: string, reply: FastifyReply) {
  const index = path.join(root, 'index.html');
  if (!fs.existsSync(index)) return false;
  reply.type('text/html; charset=utf-8').header('cache-control', 'no-cache').send(fs.readFileSync(index));
  return true;
}

const notBuilt = (app: 'PWA operator' | 'Dashboard', cmd: string) => `<!doctype html><html lang="id"><body
  style="font:16px system-ui;padding:32px;max-width:640px">
  <h1>GudangOS</h1><p>${app} belum dibangun.</p>
  <pre style="background:#f1f5f9;padding:12px;border-radius:8px">${cmd}</pre>
  <p>API tetap tersedia di <code>/api/v1</code>.</p></body></html>`;

export async function staticRoutes(app: FastifyInstance) {
  const pwaReady = fs.existsSync(path.join(WEB_DIST, 'index.html'));
  const deskReady = fs.existsSync(path.join(DESK_DIST, 'index.html'));

  // ---------- dashboard (desktop) ----------
  app.get('/desk', async (_req, reply) => {
    if (!deskReady) {
      return reply
        .status(503)
        .type('text/html')
        .send(notBuilt('Dashboard', 'cd apps/desk && npm install && npm run build'));
    }
    sendIndex(DESK_DIST, reply);
    return reply;
  });

  app.get('/desk/*', async (req, reply) => {
    const rel = decodeURIComponent((req.params as { '*': string })['*'] ?? '');
    if (!deskReady) {
      return reply.status(503).send({ error: { code: 'desk_not_built', message: 'Dashboard belum dibangun' } });
    }
    const sent = sendFile(DESK_DIST, rel, reply);
    if (sent) return sent;
    sendIndex(DESK_DIST, reply); // SPA fallback
    return reply;
  });

  // ---------- PWA operator (root) ----------
  app.get('/', async (_req, reply) => {
    if (!pwaReady) {
      return reply
        .status(503)
        .type('text/html')
        .send(notBuilt('PWA operator', 'cd apps/web && npm install && npm run build'));
    }
    sendIndex(WEB_DIST, reply);
    return reply;
  });

  app.get('/*', async (req, reply) => {
    const urlPath = decodeURIComponent((req.params as { '*': string })['*'] ?? '');

    if (urlPath.startsWith('api/')) {
      return reply.status(404).send({ error: { code: 'not_found', message: 'Rute API tidak ada' } });
    }
    if (!pwaReady) {
      return reply.status(503).send({ error: { code: 'web_not_built', message: 'PWA belum dibangun' } });
    }

    const sent = sendFile(WEB_DIST, urlPath, reply);
    if (sent) return sent;

    sendIndex(WEB_DIST, reply); // SPA fallback
    return reply;
  });
}
