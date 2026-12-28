import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pkgJson = JSON.parse(readFileSync(path.resolve(__dirname, 'package.json'), 'utf8')) as {
  version?: string;
};
const appVersion = pkgJson.version ?? '0.0.0';
const perfSource =
  !process.env.CI &&
  !process.env.GITHUB_ACTIONS &&
  process.env.FOLIO_PERF_REPORT === '1' &&
  process.env.FOLIO_PERF_TIMING_ONLY === '1' &&
  process.env.FOLIO_PERF_SOURCE;

export default defineConfig({
  ...(perfSource ? { oxc: { jsx: { runtime: 'automatic', importSource: 'preact' } } } : {}),
  define: {
    __APP_VERSION__: JSON.stringify(appVersion),
    __DEV_TEST_BOOKS__: JSON.stringify(false),
  },
  resolve: {
    alias: {
      '@': perfSource || fileURLToPath(new URL('./src', import.meta.url)),
    },
  },
  test: {
    // Let happy-dom provide per-test storage without Node's file-backed globals.
    execArgv: ['--no-experimental-webstorage'],
    environment: 'happy-dom',
    globals: true,
    setupFiles: perfSource ? [] : ['src/i18n/setupTests.ts'],
    include: [
      'src/**/*.test.ts',
      'src/**/*.test.tsx',
      'scripts/quality/**/*.test.mjs',
      'scripts/verify/**/*.test.mjs',
    ],
  },
});
