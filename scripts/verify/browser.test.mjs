// @vitest-environment node
import { execFile } from 'node:child_process';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { preview } from 'vite';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { prepareBrowser } from '../performance/browser.mjs';

vi.mock('node:child_process', () => ({ execFile: vi.fn() }));
vi.mock('vite', async (importOriginal) => ({ ...(await importOriginal()), preview: vi.fn() }));

let dir;
let variants;
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'folio-browser-test-'));
  variants = { base: path.join(dir, 'base'), candidate: path.join(dir, 'candidate'), dir };
});

afterEach(async () => {
  vi.resetAllMocks();
  vi.unstubAllEnvs();
  if (path.dirname(dir) === path.resolve(tmpdir())) await rm(dir, { recursive: true, force: true });
});

it('skips missing optional Playwright before building either side', async () => {
  vi.stubEnv('FOLIO_PLAYWRIGHT_PATH', path.join(dir, 'missing.cjs'));
  expect(await prepareBrowser(variants)).toEqual({
    unavailable: expect.stringContaining('FOLIO_PLAYWRIGHT_PATH'),
  });
  expect(execFile).not.toHaveBeenCalled();
  expect(await readdir(dir)).toEqual([]);
});

it('skips a Playwright installation with no Firefox executable', async () => {
  const module = path.join(dir, 'playwright.cjs');
  await writeFile(module, 'exports.firefox = { executablePath: () => "" };');
  vi.stubEnv('FOLIO_PLAYWRIGHT_PATH', module);
  expect(await prepareBrowser(variants)).toEqual({
    unavailable: expect.stringContaining('Firefox executable'),
  });
  expect(execFile).not.toHaveBeenCalled();
  expect(await readdir(dir)).toEqual(['playwright.cjs']);
});

it('builds both sides first and cleans up if the second preview cannot start', async () => {
  const module = path.join(dir, 'playwright.cjs');
  await writeFile(
    module,
    `exports.firefox = { executablePath: () => ${JSON.stringify(process.execPath)} };`
  );
  vi.stubEnv('FOLIO_PLAYWRIGHT_PATH', module);
  const close = vi.fn().mockResolvedValue(undefined);
  const error = Error('Could not listen');
  const sequence = [];
  vi.mocked(execFile).mockImplementation((_program, args, _options, callback) => {
    const config = JSON.parse(args.at(-1));
    sequence.push(['build', config.root, config.resolve.alias]);
    callback(null);
  });
  vi.mocked(preview).mockImplementation(async (config) => {
    sequence.push(['preview', config.root]);
    if (config.root === variants.candidate) throw error;
    return { close };
  });
  await expect(prepareBrowser(variants)).rejects.toBe(error);
  const wasmImport = '../../node_modules/djvu-rs/scalar/djvu_rs_bg.wasm?url';
  const wasm = fileURLToPath(new URL(wasmImport, import.meta.url))
    .split(path.sep)
    .join('/');
  expect(sequence).toEqual([
    ['build', variants.base, { '@': path.join(variants.base, 'src'), [wasmImport]: `${wasm}?url` }],
    [
      'build',
      variants.candidate,
      { '@': path.join(variants.candidate, 'src'), [wasmImport]: `${wasm}?url` },
    ],
    ['preview', variants.base],
    ['preview', variants.candidate],
  ]);
  expect(close).toHaveBeenCalledOnce();
  expect(await readdir(dir)).toEqual(['playwright.cjs']);
});
