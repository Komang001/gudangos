#!/usr/bin/env node
/**
 * Menjaga kontrak API: setiap route yang terdaftar di kode harus ada di api/openapi.yaml.
 *
 *   node scripts/check-api-contract.mjs
 *
 * Yang dianggap route: app.get/post/put/delete('<path>' ...) dan versi template literal.
 * Route dengan template (`/api/v1/${kind}`) dilewati karena satu deklarasi mewakili
 * beberapa path (suppliers/customers).
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function walk(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) return walk(full);
    return e.name.endsWith('.ts') ? [full] : [];
  });
}

const normalize = (p) => p.replace(/:([A-Za-z0-9_]+)/g, '{$1}');

const routes = new Set();
for (const file of walk(path.join(root, 'apps/api/src'))) {
  const text = fs.readFileSync(file, 'utf8');

  // Route literal
  for (const m of text.matchAll(/app\.(?:get|post|put|delete)\(\s*'([^']+)'/g)) {
    if (!m[1].startsWith('/api/')) continue;
    routes.add(normalize(m[1]));
  }

  // Route yang dibuat dalam loop, mis. for (const kind of ['suppliers','customers'])
  const loops = [...text.matchAll(/for \(const (\w+) of \[([^\]]+)\]/g)].map((m) => ({
    name: m[1],
    values: [...m[2].matchAll(/'([^']+)'/g)].map((v) => v[1]),
  }));

  for (const m of text.matchAll(/app\.(?:get|post|put|delete)\(\s*`([^`]+)`/g)) {
    const template = m[1];
    if (!template.startsWith('/api/')) continue;
    const loop = loops.find((l) => template.includes('${' + l.name + '}'));
    if (!loop) continue;
    for (const value of loop.values) {
      routes.add(normalize(template.replace('${' + loop.name + '}', value)));
    }
  }
}

const spec = fs.readFileSync(path.join(root, 'api/openapi.yaml'), 'utf8');
const documented = new Set();
for (const m of spec.matchAll(/^ {2}(\/api\/[^:]+):\s*$/gm)) {
  documented.add(m[1].trim());
}

const missing = [...routes].filter((r) => !documented.has(r)).sort();
const stale = [...documented].filter((d) => !routes.has(d)).sort();

console.log(`Route di kode      : ${routes.size}`);
console.log(`Path di openapi    : ${documented.size}`);

if (missing.length) {
  console.log(`\nBelum terdokumentasi (${missing.length}):`);
  for (const m of missing) console.log('  -', m);
}
if (stale.length) {
  console.log(`\nAda di openapi tapi tidak ditemukan di kode (${stale.length}):`);
  for (const s of stale) console.log('  -', s);
}

if (missing.length || stale.length) {
  console.log('\nKontrak API tidak sinkron. Perbarui api/openapi.yaml.');
  process.exit(1);
}
console.log('\nKontrak API sinkron.');
