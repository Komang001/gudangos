import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(fileURLToPath(import.meta.url));

/**
 * Menyuntik daftar precache ke dist/sw.js setelah build.
 * Tanpa ini, reload saat offline hanya mendapat index.html tanpa JS/CSS -> layar kosong.
 */
/** Prefix aset; di GitHub Pages UI berada di /<repo>/, bukan di akar domain. */
const BASE = process.env.VITE_BASE ?? '/';

function injectPrecache() {
  return {
    name: 'gudangos-inject-precache',
    closeBundle() {
      const dist = path.join(root, 'dist');
      const swPath = path.join(dist, 'sw.js');
      if (!fs.existsSync(swPath)) return;

      const assetsDir = path.join(dist, 'assets');
      const assets = fs.existsSync(assetsDir)
        ? fs.readdirSync(assetsDir).map((f) => `${BASE}assets/${f}`)
        : [];
      const list = [BASE, `${BASE}index.html`, `${BASE}manifest.webmanifest`, `${BASE}icon.svg`, ...assets];

      const sw = fs.readFileSync(swPath, 'utf8').replace('__PRECACHE__', JSON.stringify(list));
      fs.writeFileSync(swPath, sw);
      this.info?.(`sw.js precache: ${list.length} file`);
    },
  };
}

export default defineConfig({
  plugins: [react(), injectPrecache()],
  base: BASE,
  server: {
    host: '127.0.0.1',
    port: 5173,
    proxy: {
      '/api': 'http://127.0.0.1:8080',
      '/health': 'http://127.0.0.1:8080',
    },
  },
  build: {
    outDir: 'dist',
    sourcemap: false,
    target: 'es2020',
  },
});
