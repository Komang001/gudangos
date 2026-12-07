import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  // Dashboard disajikan API di /desk. Saat UI dipisah (GitHub Pages), prefix diatur
  // lewat VITE_BASE — mis. VITE_BASE=/gudangos/desk/.
  base: process.env.VITE_BASE ?? '/desk/',
  server: {
    host: '127.0.0.1',
    port: 5174,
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
