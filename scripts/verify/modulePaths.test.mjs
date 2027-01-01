// @vitest-environment node
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, expect, it } from 'vitest';

const script = fileURLToPath(new URL('../check-module-paths.mjs', import.meta.url));
const modules = {
  './assets/lazy.js': './assets/lazy-hash.js',
  './assets/lazy.css': './assets/lazy-hash.css',
};
const importMap = `<script type="importmap">${JSON.stringify({ imports: modules })}</script>`;
const entryTag = '<script type="module" src="./assets/index-hash.js"></script>';
const pdfWasm = 'wasmUrl: new URL("./runtime/pdf-wasm/", page).href';
const serviceWorker = 'new Workbox("./sw.js", { scope: "./", type: "classic" });';
const fixture = {
  'index.html': importMap + entryTag,
  'sw.js': '',
  'assets/index-hash.js': `
    const __vite__mapDeps = (i, m = __vite__mapDeps, d = (m.f ||= ["./lazy.css"])) => i.map(i => d[i]);
    export { run } from "./lazy.js";
    import(\`./lazy.js\`);
    new Worker(new URL("worker-hash.js", import.meta.url), { type: "module" });
    const pdf = new URL("pdf.min-hash.mjs", import.meta.url).href;
    import(pdf);
    function pdfOptions(page) { return { ${pdfWasm} }; }
    ${serviceWorker}
  `,
  'assets/lazy-hash.js': 'export const run = () => {};',
  'assets/lazy-hash.css': '',
  'assets/worker-hash.js': 'import("./worker-support.js");',
  'assets/worker-support.js': 'new URL("worker.wasm", import.meta.url);',
  'assets/worker.wasm': '',
  'assets/pdf.min-hash.mjs': 'export {};',
  'runtime/pdf-wasm/jbig2.wasm': '',
  'runtime/pdf-wasm/jbig2_nowasm_fallback.js': 'export {};',
  'runtime/pdf-wasm/openjpeg.wasm': '',
  'runtime/pdf-wasm/openjpeg_nowasm_fallback.js': 'export {};',
  'runtime/pdf-wasm/qcms_bg.wasm': '',
};
let directory;

beforeEach(() => {
  const scratch = path.resolve('test-results');
  mkdirSync(scratch, { recursive: true });
  directory = mkdtempSync(path.join(scratch, 'module-paths-'));
});

afterEach(() => rmSync(directory, { recursive: true, force: true }));

function validate(overrides = {}) {
  for (const [file, input] of Object.entries({ ...fixture, ...overrides })) {
    if (input === null) continue;
    const destination = path.join(directory, file);
    mkdirSync(path.dirname(destination), { recursive: true });
    writeFileSync(destination, input);
  }
  const result = spawnSync(process.execPath, [script, directory], { encoding: 'utf8' });
  if (result.error) throw result.error;
  return result;
}

it('resolves document aliases, split CSS, worker-relative imports, WASM and PDF asset URLs', () => {
  const result = validate();
  expect(result.stderr).toBe('');
  expect(result.status).toBe(0);
});

it('allows a lazy parser job and its worker entry to share a support chunk', () => {
  const result = validate({
    'assets/parser.worker-hash.js': 'import "./support.js"; import("./job.js");',
    'assets/job.js': 'export * from "./support.js";',
    'assets/support.js': 'export const shared = 1;',
  });
  expect(result.stderr).toBe('');
  expect(result.status).toBe(0);
});

it.each(['parser.worker-hash.js', 'job.js'])(
  'rejects a parser worker cycle through %s',
  (target) => {
    const result = validate({
      'assets/parser.worker-hash.js': 'import("./job.js");',
      'assets/job.js': 'import "./support.js";',
      'assets/support.js': `export * from "./${target}";`,
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`${target}: circular imports in the parser worker graph`);
  }
);

it.each([
  ['missing map', entryTag, 'missing import map'],
  ['late map', entryTag + importMap, 'missing import map'],
  ['duplicate map', importMap + importMap + entryTag, 'expected one import map'],
  [
    'root-relative entry',
    importMap + entryTag.replace('./assets', '/assets'),
    'relative module URL',
  ],
  [
    'missing module preload',
    importMap + entryTag + '<link rel="modulepreload" href="./assets/missing.js">',
    './assets/missing.js',
  ],
  [
    'missing stylesheet',
    importMap + entryTag + '<link rel="stylesheet" href="./assets/missing.css">',
    './assets/missing.css',
  ],
])('rejects HTML with %s', (_description, html, message) => {
  const result = validate({ 'index.html': html });
  expect(result.status).toBe(1);
  expect(result.stderr).toContain(message);
});

it.each([
  ['a dangling alias', { 'assets/lazy-hash.js': null }, 'import map entry ./assets/lazy.js'],
  ['a missing static import', { 'assets/lazy-hash.js': 'import "./missing.js";' }, './missing.js'],
  [
    'a missing dynamic import',
    { 'assets/lazy-hash.js': 'import("./missing.js");' },
    './missing.js',
  ],
  [
    'an unresolved bare import',
    { 'assets/lazy-hash.js': 'import "missing-package";' },
    'missing-package',
  ],
  [
    'a different alias query',
    { 'assets/lazy-hash.js': 'import("./lazy.js?missing");' },
    './lazy.js?missing',
  ],
  [
    'a CSS preload without an alias',
    {
      'assets/index-hash.js': fixture['assets/index-hash.js'].replace(
        './lazy.css',
        './missing.css'
      ),
    },
    './missing.css',
  ],
  [
    'a worker import that relies on the document map',
    {
      'assets/worker-hash.js': 'import("./lazy.js");',
    },
    'assets/worker-hash.js: unresolved path ./lazy.js',
  ],
  ['a missing worker entry', { 'assets/worker-hash.js': null }, 'worker-hash.js'],
  ['a missing WASM asset', { 'assets/worker.wasm': null }, 'worker.wasm'],
  ['a missing PDF module', { 'assets/pdf.min-hash.mjs': null }, 'pdf.min-hash.mjs'],
  [
    'a missing PDF WASM base',
    { 'assets/index-hash.js': fixture['assets/index-hash.js'].replace(pdfWasm, '') },
    'expected one page-relative PDF wasmUrl',
  ],
  [
    'a PDF WASM base pointing to the wrong directory',
    {
      'assets/index-hash.js': fixture['assets/index-hash.js'].replace(
        'runtime/pdf-wasm/',
        'runtime/wrong/'
      ),
    },
    './runtime/wrong/jbig2.wasm',
  ],
  [
    'a missing PDF fallback module',
    { 'runtime/pdf-wasm/openjpeg_nowasm_fallback.js': null },
    './runtime/pdf-wasm/openjpeg_nowasm_fallback.js',
  ],
  ['a missing service worker', { 'sw.js': null }, 'service worker: unresolved path ./sw.js'],
  [
    'a missing service worker registration',
    { 'assets/index-hash.js': fixture['assets/index-hash.js'].replace(serviceWorker, '') },
    'Missing emitted service worker registration',
  ],
  [
    'a wrong service worker registration URL',
    {
      'assets/index-hash.js': fixture['assets/index-hash.js'].replace('./sw.js', './missing-sw.js'),
    },
    'Invalid service worker registration URL ./missing-sw.js',
  ],
  [
    'an unknown computed import',
    { 'assets/lazy-hash.js': 'import(runtimeModule);' },
    'cannot verify dynamic import runtimeModule',
  ],
])('rejects %s', (_description, overrides, message) => {
  const result = validate(overrides);
  expect(result.status).toBe(1);
  expect(result.stderr).toContain(message);
});
