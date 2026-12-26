import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwind from '@tailwindcss/vite';
import { fileURLToPath } from 'node:url';
export default defineConfig({
  root: fileURLToPath(new URL('.', import.meta.url)),
  plugins: [react(), tailwind()],
  resolve: { alias: { 'elkjs/lib/elk.bundled.js': fileURLToPath(new URL('src/no-elk.ts', import.meta.url)) } },
  // Both listeners' CSP refuses data: fonts, so every asset ships as a file.
  // The list of packed licences is for scripts/release-manifest.mjs.
  build: { outDir: '../../dist/ui', emptyOutDir: true, assetsInlineLimit: 0, chunkSizeWarningLimit: 1600, license: { fileName: 'licences.json' },
    rollupOptions: { input: ['index.html', 'diagram.html'].map((page) => fileURLToPath(new URL(page, import.meta.url))) } },
  server: { host: '127.0.0.1' },
});
