import { configDefaults, defineConfig } from 'vitest/config';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  root: rootDir,
  resolve: {
    alias: {
      '@': path.resolve(rootDir, 'apps/web/src'),
    },
  },
  test: {
    projects: [
      {
        extends: true,
        test: {
          name: 'workspace',
          environment: 'jsdom',
          include: ['apps/**/*.test.{ts,tsx}', 'packages/**/*.test.{ts,tsx}'],
          exclude: [...configDefaults.exclude, 'apps/gateway/**'],
          setupFiles: ['apps/web/test/setup.ts'],
        },
      },
      {
        extends: true,
        test: {
          name: 'gateway',
          env: { CODEX_OAUTH_CALLBACK_ENABLED: 'false' },
          environment: 'node',
          globals: true,
          include: ['apps/gateway/src/**/*.test.ts'],
        },
      },
    ],
  },
});
