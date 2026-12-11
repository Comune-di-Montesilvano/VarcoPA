import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

// Solo sviluppo: il dev server inoltra /api/admin al listener admin del backend
// (in produzione lo fa nginx, vedi nginx/default.conf). L'header Origin del
// browser passa invariato: deve coincidere con ADMIN_ORIGIN del backend.
const adminTarget = process.env.ADMIN_API_TARGET ?? 'http://backend:8081';

export default defineConfig({
  plugins: [react()],
  build: {
    // Nessun data: URI inline per gli asset (CSP img-src 'self' data: lo
    // permetterebbe, ma file separati sono piu' semplici da verificare).
    assetsInlineLimit: 0,
  },
  server: {
    port: 3000,
    host: '0.0.0.0',
    strictPort: true,
    watch: { usePolling: true },
    proxy: {
      '/api/admin': { target: adminTarget, changeOrigin: false },
    },
  },
});
