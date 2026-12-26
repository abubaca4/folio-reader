// @vitest-environment node
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, expect, it } from 'vitest';

const script = fileURLToPath(new URL('../check-bundle-budget.mjs', import.meta.url));
let workspace;

beforeEach(() => {
  const scratch = path.resolve('test-results');
  mkdirSync(scratch, { recursive: true });
  workspace = mkdtempSync(path.join(scratch, 'bundle-budget-'));
});

afterEach(() => rmSync(workspace, { recursive: true, force: true }));

function writeAssets(entries, preloads = []) {
  const assets = path.join(workspace, 'dist', 'assets');
  mkdirSync(assets, { recursive: true });
  for (const [name, content] of Object.entries({
    'ReaderView-fixture.js': 'export default 0;',
    ...entries,
  })) {
    writeFileSync(path.join(assets, name), content);
  }
  const entry = Object.keys(entries).find((name) => name.startsWith('index-'));
  const tags = preloads.map((name) => `<link rel="modulepreload" href="./assets/${name}">`);
  const scriptTag = entry ? `<script type="module" src="./assets/${entry}"></script>` : '';
  writeFileSync(path.join(workspace, 'dist', 'index.html'), [scriptTag, ...tags].join('\n'));
}

function checkBudget() {
  const result = spawnSync(process.execPath, [script], { cwd: workspace, encoding: 'utf8' });
  if (result.error) throw result.error;
  return result;
}

it('fails when the assets directory is absent', () => {
  const result = checkBudget();
  expect(result.status).toBe(1);
  expect(result.stderr).toContain('dist/assets/ not found');
});

it('fails when no startup entry is present', () => {
  writeAssets({ 'lazy-fixture.js': 'export default 0;' });
  const result = checkBudget();
  expect(result.status).toBe(1);
  expect(result.stderr).toContain('No startup entry chunk');
});

it('fails when HTML preloads an entry without executing it', () => {
  writeAssets({ 'index-fixture.js': '' });
  writeFileSync(
    path.join(workspace, 'dist', 'index.html'),
    '<link rel="modulepreload" href="./assets/index-fixture.js">'
  );
  const result = checkBudget();
  expect(result.status).toBe(1);
  expect(result.stderr).toContain('does not load a startup entry');
});

it('accepts the exact raw boundary and leaves lazy chunks outside the startup budget', () => {
  writeAssets({
    'index-fixture.js': ' '.repeat(300_000),
    'lazy-fixture.js': ' '.repeat(400_000),
  });
  const result = checkBudget();
  expect(result.status).toBe(0);
  expect(result.stdout).toContain('within 300 kB / 100 kB budget');
});

it('fails a raw-only overage even when another startup entry is within budget', () => {
  writeAssets({
    'index-large.js': ' '.repeat(300_001),
    'index-small.js': 'export default 0;',
  });
  const result = checkBudget();
  expect(result.status).toBe(1);
  expect(result.stderr).toMatch(/index-large\.js \(300\.00 kB raw, 0\.\d+ kB gzip\) exceeds/);
});

it('fails a gzip-only overage with raw bytes below the startup limit', () => {
  // Xorshift32 gives deterministic high-entropy bytes. The budget reads bytes
  // from build output and does not execute this fixture.
  let state = 0x9e3779b9;
  const bytes = Buffer.alloc(110_000);
  for (let i = 0; i < bytes.length; i++) {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    bytes[i] = state & 0xff;
  }
  writeAssets({ 'index-fixture.js': bytes });
  const result = checkBudget();
  expect(result.status).toBe(1);
  expect(result.stderr).toMatch(/110\.00 kB raw, 110\.\d+ kB gzip\) exceeds/);
});

it('fails a missing eager dependency and a preloaded reader', () => {
  writeAssets({ 'index-fixture.js': '' }, ['missing.js', 'ReaderView-fixture.js']);
  const result = checkBudget();
  expect(result.status).toBe(1);
  expect(result.stderr).toContain('Missing startup scripts: missing.js');
  expect(result.stderr).toContain('ReaderView is loaded at startup');
});

it('fails excess eager scripts and bytes independently', () => {
  const entry = { 'index-fixture.js': ' '.repeat(280_000) };
  writeAssets({ ...entry, 'dep-large.js': ' '.repeat(150_000) }, ['dep-large.js']);
  const large = checkBudget();
  expect(large.status).toBe(1);
  expect(large.stdout).toContain('Eager JS: 2 chunks, 430.00 kB');
  expect(large.stderr).toContain('Eager JS exceeds');

  const names = Array.from({ length: 15 }, (_, index) => `dep-${index}.js`);
  writeAssets({ ...entry, ...Object.fromEntries(names.map((name) => [name, ' '])) }, names);
  const many = checkBudget();
  expect(many.status).toBe(1);
  expect(many.stdout).toContain('Eager JS: 16 chunks, 280.01 kB');
  expect(many.stderr).toContain('Eager JS exceeds');
});

it('fails a reader chunk larger than the lazy reader budget', () => {
  writeAssets({ 'index-fixture.js': '', 'ReaderView-fixture.js': ' '.repeat(105_001) });
  const result = checkBudget();
  expect(result.status).toBe(1);
  expect(result.stderr).toContain('ReaderView exceeds 105.00 kB');
});

it('reports precache entries and bytes for eager and lazy scripts', () => {
  writeAssets({ 'index-fixture.js': ' '.repeat(1024), 'ReaderView-fixture.js': ' '.repeat(512) });
  const manifest = [
    { revision: 'fixture', url: 'assets/index-fixture.js' },
    { revision: null, url: 'assets/ReaderView-fixture.js' },
  ];
  writeFileSync(
    path.join(workspace, 'dist', 'sw.js'),
    `self.precache = ${JSON.stringify(manifest)};`
  );
  const result = checkBudget();
  expect(result.status).toBe(0);
  expect(result.stdout).toContain('Precache: 2 files, 1.50 KiB raw.');
});
