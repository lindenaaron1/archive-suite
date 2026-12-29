import path from 'node:path';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';
import { packageLicences } from './build/package-licences.ts';
import { scopeCss } from './build/scope-css.ts';
import { licences } from './src/ui/build/licences.ts';

const LOCAL = process.env.ARCHIVE_LOCAL ?? 'http://127.0.0.1:4630';
const toLocal = { target: LOCAL, changeOrigin: true, headers: { origin: LOCAL } };

export default defineConfig({
  root: import.meta.dirname,
  plugins: [react(), licences(), packageLicences()],
  // The sign-in library of AWS asks for the name Node.js gives to the window.
  define: { global: 'globalThis' },
  css: { postcss: { plugins: [scopeCss([{ fileEndsWith: 'src/ui/styles/index.css', wrapper: '.sf-area' }])] } },
  build: { outDir: path.resolve(import.meta.dirname, '../dist/web'), emptyOutDir: true, target: 'es2022', sourcemap: false, assetsDir: 'assets', chunkSizeWarningLimit: 1500 },
  // For working on the pages: `npm run local` in one window, `npx vite --config web/vite.config.ts` in another.
  server: { host: '127.0.0.1', port: 4632, proxy: { '/api': toLocal, '/config.json': toLocal } },
});
