import { foldkit } from '@foldkit/vite-plugin';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  plugins: [foldkit()],
  base: '/app/',
  resolve: { alias: [{ find: /^effect$/, replacement: fileURLToPath(new URL('./node_modules/effect/dist/index.js', import.meta.url)) }], dedupe: ['effect'] },
  server: { fs: { allow: ['..'] } },
  build: { outDir: 'dist', emptyOutDir: true, target: 'safari16' },
  test: { environment: 'happy-dom' },
});
