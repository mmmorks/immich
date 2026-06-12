import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import swc from 'unplugin-swc';
import tsconfigPaths from 'vite-tsconfig-paths';
import { defineConfig } from 'vitest/config';

const serverRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

// Integration tier: boots real workers over real HTTP against a temp filesystem. Unlike the
// medium tier it needs no Postgres/Docker — it exercises the media worker with real sharp and a
// real socket, so it runs anywhere the unit suite does.
export default defineConfig({
  test: {
    name: 'server:integration',
    root: serverRoot,
    globals: true,
    include: ['test/integration/**/*.spec.ts'],
    server: {
      deps: {
        fallbackCJS: true,
      },
    },
    env: {
      TZ: 'UTC',
    },
  },
  plugins: [swc.vite(), tsconfigPaths()],
});
