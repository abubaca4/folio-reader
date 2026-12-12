import { createReadStream, existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import preact from '@preact/preset-vite';
import { visualizer } from 'rollup-plugin-visualizer';
import { defineConfig, type Plugin, type PluginOption } from 'vite';
import { VitePWA } from 'vite-plugin-pwa';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pkgJson = JSON.parse(readFileSync(path.resolve(__dirname, 'package.json'), 'utf8')) as {
  version?: string;
};
const appVersion = pkgJson.version ?? '0.0.0';

/**
 * Dev/preview-only plugin exposing `test-books/` over HTTP streaming for local
 * testing without bundling test books into `dist/`.
 */
function devTestBooksPlugin(): Plugin {
  const testBooksDir = path.resolve(__dirname, 'test-books');
  const prefix = '/__dev-test-books/';

  const attachMiddleware = (middlewares: {
    use: (
      path: string,
      handler: (
        req: { url?: string; method?: string },
        res: {
          statusCode: number;
          setHeader: (name: string, value: string | number) => void;
          end: (body?: string) => void;
        } & NodeJS.WritableStream,
        next: () => void
      ) => void
    ) => void;
  }) => {
    middlewares.use(prefix, (req, res, next) => {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        next();
        return;
      }
      if (!existsSync(testBooksDir)) {
        res.statusCode = 404;
        res.end('No test-books directory');
        return;
      }

      const rawUrl = (req.url ?? '/').split('?')[0] ?? '/';
      const decoded = decodeURIComponent(rawUrl).replace(/^\/+/, '');

      if (decoded === '' || decoded === 'manifest.json') {
        const entries = readdirSync(testBooksDir, { withFileTypes: true })
          .filter((entry) => entry.isFile())
          .map((entry) => {
            const fullPath = path.join(testBooksDir, entry.name);
            const stats = statSync(fullPath);
            return {
              name: entry.name,
              size: stats.size,
              mtime: stats.mtimeMs,
            };
          })
          .sort((a, b) => a.name.localeCompare(b.name));

        res.statusCode = 200;
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.end(JSON.stringify({ files: entries }));
        return;
      }

      const resolved = path.resolve(testBooksDir, decoded);
      if (!resolved.startsWith(testBooksDir + path.sep) || !existsSync(resolved)) {
        res.statusCode = 404;
        res.end('Not found');
        return;
      }

      const stats = statSync(resolved);
      if (!stats.isFile()) {
        res.statusCode = 404;
        res.end('Not a file');
        return;
      }

      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/octet-stream');
      res.setHeader('Content-Length', stats.size);
      if (req.method === 'HEAD') {
        res.end();
        return;
      }
      createReadStream(resolved).pipe(res);
    });
  };

  return {
    name: 'folio-dev-test-books',
    configureServer(server) {
      attachMiddleware(server.middlewares);
    },
    configurePreviewServer(server) {
      attachMiddleware(server.middlewares);
    },
  };
}

export default defineConfig(({ mode }) => {
  const analyze = process.env.ANALYZE === 'true';
  // Local test-book streaming stays out of production bundles so release builds
  // never probe `__dev-test-books/manifest.json` alongside the deployed app.
  const devTestBooksEnabled = mode !== 'production';
  const plugins: PluginOption[] = [
    preact(),
    {
      name: 'djvu-notices',
      apply: 'build',
      generateBundle() {
        const source = ['LICENSE', 'THIRD_PARTY_NOTICES'].map(name =>
          readFileSync(path.resolve(__dirname, 'node_modules/djvu-rs', name), 'utf8')
        ).join('\n');
        this.emitFile({ type: 'asset', fileName: 'licenses/djvu-rs.txt', source });
      },
    },
    ...(devTestBooksEnabled ? [devTestBooksPlugin()] : []),
    VitePWA({
      registerType: 'autoUpdate',
      includeAssets: ['icons/icon-192.svg', 'icons/icon-512.svg', 'icons/icon-192.png', 'icons/icon-512.png'],
      manifest: {
        name: 'Folio Reader',
        short_name: 'Folio',
        description: 'Offline-first cloud-synced e-book reader PWA',
        start_url: './',
        scope: './',
        display: 'standalone',
        background_color: '#faf8f5',
        theme_color: '#1e293b',
        icons: [
          {
            src: './icons/icon-192.png',
            sizes: '192x192',
            type: 'image/png',
            purpose: 'any',
          },
          {
            src: './icons/icon-512.png',
            sizes: '512x512',
            type: 'image/png',
            purpose: 'any maskable',
          },
          {
            src: './icons/icon-192.svg',
            sizes: '192x192',
            type: 'image/svg+xml',
            purpose: 'any',
          },
        ],
      },
      workbox: {
        globPatterns: ['**/*.{js,mjs,css,html,svg,png,woff2,wasm}'],
        globIgnores: ['stats.html'],
        navigateFallback: null,
      },
    }),
  ];

  if (analyze) {
    plugins.push(
      visualizer({
        filename: 'dist/stats.html',
        gzipSize: true,
        open: false,
        template: 'treemap',
      }) as PluginOption
    );
  }

  return {
    base: './',
    define: {
      __APP_VERSION__: JSON.stringify(appVersion),
      __DEV_TEST_BOOKS__: JSON.stringify(devTestBooksEnabled),
    },
    optimizeDeps: { exclude: ['djvu-rs'] },
    resolve: {
      alias: {
        'djvu-rs': path.resolve(__dirname, 'node_modules/djvu-rs/scalar/djvu_rs.js'),
        '@': fileURLToPath(new URL('./src', import.meta.url)),
      },
    },
    worker: {
      format: 'es',
    },
    // Web API floor: OPFS + CompressionStream require Chrome/Edge 108+, Firefox 113+, Safari 16.4+.
    build: {
      target: ['es2020', 'chrome108', 'edge108', 'firefox113', 'safari16.4'],
      rollupOptions: {
        output: {
          manualChunks(id) {
            if (id.includes('node_modules/preact')) return 'vendor-preact';
            if (id.includes('node_modules/idb')) return 'vendor-idb';
            if (id.includes('/src/storage/dropbox/')) return 'cloud-dropbox';
            if (id.includes('/src/storage/webdav/')) return 'cloud-webdav';
            return undefined;
          },
        },
      },
    },
    esbuild: mode === 'production' ? { drop: ['debugger'] } : undefined,
    plugins,
  };
});
