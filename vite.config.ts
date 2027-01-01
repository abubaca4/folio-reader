import { execFileSync } from 'node:child_process';
import { createReadStream, existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import preact from '@preact/preset-vite';
import { visualizer } from 'rollup-plugin-visualizer';
import { defineConfig, normalizePath, type Plugin, type PluginOption } from 'vite';
import { VitePWA } from 'vite-plugin-pwa';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pkgJson = JSON.parse(readFileSync(path.resolve(__dirname, 'package.json'), 'utf8')) as {
  version?: string;
};
const appVersion = pkgJson.version ?? '0.0.0';

function validateModulePaths(): Plugin {
  let directory: string | undefined;
  return {
    name: 'folio-validate-module-paths',
    apply: 'build',
    configResolved({ root, build }) {
      if (build.write && !build.ssr) directory = path.resolve(root, build.outDir);
    },
    closeBundle: {
      order: 'post',
      sequential: true,
      handler(error) {
        if (error || !directory) return;
        const script = path.join(__dirname, 'scripts/check-module-paths.mjs');
        execFileSync(process.execPath, [script, directory], { stdio: 'inherit' });
      },
    },
  };
}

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

/**
 * PDF.js fetches built-in CMaps, standard-font data, WASM image decoders
 * (JPXDecode/JBIG2Decode/CCITTFaxDecode) and a CMYK ICC profile by URL at
 * render time. Omitting those bases makes the matching images and fonts
 * render blank while the rest of the page draws. Copy the data files from
 * pdfjs-dist verbatim — PDF.js builds `${base}${name}.bcmap` URLs, so file
 * names must be preserved — and precache them with the shell.
 */
const pdfjsDistDir = path.resolve(__dirname, 'node_modules/pdfjs-dist');
const pdfjsWasmFiles = [
  'openjpeg.wasm',
  'openjpeg_nowasm_fallback.js',
  'jbig2.wasm',
  'jbig2_nowasm_fallback.js',
  'qcms_bg.wasm',
];
const pdfjsAssetFiles = new Map<string, string[]>(
  (['cmaps', 'standard_fonts', 'iccs'] as const).map((dir) => [
    dir,
    readdirSync(path.join(pdfjsDistDir, dir)),
  ])
);
pdfjsAssetFiles.set('wasm', [
  ...pdfjsWasmFiles,
  ...readdirSync(path.join(pdfjsDistDir, 'wasm')).filter((name) => name.startsWith('LICENSE')),
]);

function pdfjsAssetsPlugin(): Plugin {
  const assetTypes: Record<string, string> = {
    '.bcmap': 'application/octet-stream',
    '.icc': 'application/octet-stream',
    '.pfb': 'application/octet-stream',
    '.ttf': 'font/ttf',
    '.wasm': 'application/wasm',
    '.js': 'text/javascript; charset=utf-8',
  };
  return {
    name: 'folio-pdfjs-assets',
    generateBundle() {
      for (const [dir, files] of pdfjsAssetFiles) {
        for (const name of files) {
          this.emitFile({
            type: 'asset',
            fileName: `pdfjs/${dir}/${name}`,
            source: readFileSync(path.join(pdfjsDistDir, dir, name)),
          });
        }
      }
    },
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const pathname = decodeURIComponent((req.url ?? '').split('?')[0]);
        const marker = pathname.indexOf('/pdfjs/');
        if (marker < 0) {
          next();
          return;
        }
        const [dir, name] = pathname.slice(marker + '/pdfjs/'.length).split('/');
        const files = dir ? pdfjsAssetFiles.get(dir) : undefined;
        if (!name || !files?.includes(name)) {
          res.statusCode = 404;
          res.end('Not found');
          return;
        }
        const filePath = path.join(pdfjsDistDir, dir, name);
        res.statusCode = 200;
        res.setHeader('Content-Type', assetTypes[path.extname(name)] ?? 'application/octet-stream');
        res.setHeader('Content-Length', statSync(filePath).size);
        createReadStream(filePath).pipe(res);
      });
    },
  };
}

const chunkGroups = [
  { name: 'vendor-preact', test: /\/node_modules\/preact\// },
  { name: 'vendor-idb', test: /\/node_modules\/idb\// },
  { name: 'cloud-dropbox', test: /\/src\/storage\/dropbox\// },
  { name: 'cloud-webdav', test: /\/src\/storage\/webdav\// },
];

function splitParserWorker(): Plugin {
  let parserEntry: string | undefined;
  return {
    name: 'folio-parser-worker-chunks',
    options({ input }) {
      if (typeof input !== 'string') return;
      const entry = normalizePath(input);
      // The performance comparison reuses this config for separate checkouts.
      if (entry.endsWith('/src/workers/parser.worker.ts')) parserEntry = entry;
    },
    outputOptions(options) {
      if (!parserEntry) return;
      return {
        ...options,
        codeSplitting: {
          groups: [
            // Share the entry's static dependencies without sending lazy chunks back through its dispatch code.
            {
              name: 'parser-worker-core',
              tags: ['$initial'],
              test: (id) => normalizePath(id) !== parserEntry,
              priority: 1,
            },
            // PDF parsing and ingest share device-local password handling.
            { name: 'parser-worker-pdf-password', test: /\/src\/parsers\/pdfPassword\.ts$/ },
            // The lazy compound-file probe and format detection share early Word signatures.
            {
              name: 'parser-worker-word-signatures',
              test: /\/src\/parsers\/signatures\/word\.ts$/,
            },
          ],
        },
      };
    },
  };
}

function engineNoticesPlugin(): Plugin {
  return {
    name: 'folio-engine-notices',
    apply: 'build',
    generateBundle() {
      const source = ['LICENSE', 'THIRD_PARTY_NOTICES']
        .map((name) => readFileSync(path.resolve(__dirname, 'node_modules/djvu-rs', name), 'utf8'))
        .join('\n');
      this.emitFile({ type: 'asset', fileName: 'licenses/djvu-rs.txt', source });
      const metafileNotices = ['README.md', 'LICENSE-APACHE']
        .map((name) => readFileSync(path.resolve(__dirname, 'vendor/metafile-rs', name), 'utf8'))
        .join('\n');
      this.emitFile({
        type: 'asset',
        fileName: 'licenses/metafile-rs.txt',
        source: metafileNotices,
      });
    },
  };
}

export default defineConfig(({ mode }) => {
  const analyze = process.env.ANALYZE === 'true';
  // Only development builds expose the local test-book manifest.
  const devTestBooksEnabled = mode !== 'production';
  const plugins: PluginOption[] = [
    preact(),
    pdfjsAssetsPlugin(),
    engineNoticesPlugin(),
    ...(devTestBooksEnabled ? [devTestBooksPlugin()] : []),
    VitePWA({
      strategies: 'injectManifest',
      srcDir: 'src',
      filename: 'sw.ts',
      registerType: 'autoUpdate',
      includeManifestIcons: false, // Already covered by the precache globs.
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
      injectManifest: {
        // The worker is registered as a classic script and has no module imports at runtime.
        rollupFormat: 'iife',
        globPatterns: ['**/*.{js,mjs,css,html,svg,png,woff2,wasm,bcmap,pfb,ttf,icc}'],
        globIgnores: ['stats.html'],
      },
    }),
    validateModulePaths(),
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
      plugins: () => [splitParserWorker()],
    },
    // Web API floor: OPFS + CompressionStream require Chrome/Edge 108+, Firefox 113+, Safari 16.4+.
    build: {
      chunkImportMap: true,
      target: ['es2020', 'chrome108', 'edge108', 'firefox113', 'safari16.4'],
      rolldownOptions: {
        output: {
          codeSplitting: { groups: chunkGroups },
        },
      },
    },
    plugins,
  };
});
