import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { normalizePath, preview } from 'vite';
import { measureBrowserTurns } from './browserTurns.mjs';

const configFile = fileURLToPath(new URL('../../vite.config.ts', import.meta.url));
const djvuWasm = normalizePath(
  fileURLToPath(new URL('../../node_modules/djvu-rs/scalar/djvu_rs_bg.wasm', import.meta.url))
);
const require = createRequire(import.meta.url);
const execute = promisify(execFile);

function findFirefox() {
  const override = process.env.FOLIO_PLAYWRIGHT_PATH;
  const request = override ? path.resolve(override) : 'playwright-core';
  let modulePath;
  try {
    modulePath = require.resolve(request);
  } catch (error) {
    if (error.code !== 'MODULE_NOT_FOUND') throw error;
    return {
      unavailable: override
        ? 'FOLIO_PLAYWRIGHT_PATH does not resolve to an installed Playwright module.'
        : 'Optional playwright-core is missing. FOLIO_PLAYWRIGHT_PATH can point to an existing installation.',
    };
  }
  const { firefox } = require(modulePath);
  if (!firefox || !existsSync(firefox.executablePath())) {
    return { unavailable: 'The Playwright Firefox executable is missing.' };
  }
  return { firefox };
}

function buildConfig(root, outDir) {
  return {
    root,
    configFile,
    mode: 'production',
    logLevel: 'silent',
    envFile: false,
    envDir: false,
    envPrefix: [],
    resolve: {
      alias: {
        '@': path.join(root, 'src'),
        // The worker imports this asset explicitly from the checkout's node_modules.
        '../../node_modules/djvu-rs/scalar/djvu_rs_bg.wasm?url': `${djvuWasm}?url`,
      },
    },
    build: { outDir, emptyOutDir: true },
    preview: { host: '127.0.0.1', port: 0 },
  };
}

async function buildSide(config, dir, side) {
  // The PWA plugin runs a nested Vite build with its own logger.
  const command = 'import { build } from "vite"; await build(JSON.parse(process.argv[1]));';
  try {
    await execute(
      process.execPath,
      ['--input-type=module', '--eval', command, JSON.stringify(config)],
      {
        cwd: path.dirname(configFile),
        env: { ...process.env, NODE_ENV: 'production', ANALYZE: 'false' },
        windowsHide: true,
        timeout: 120_000,
      }
    );
  } catch (error) {
    const log = path.join(dir, `browser-build-${side}.log`);
    await writeFile(log, [error.stdout, error.stderr, error.message].filter(Boolean).join('\n'));
    throw Error(`Browser build failed for ${side}. See ${log}`, { cause: error });
  }
}

export async function prepareBrowser({ base, candidate, dir }) {
  const { firefox, unavailable } = findFirefox();
  if (unavailable) return { unavailable };

  const parent = path.resolve(dir);
  const scratch = await mkdtemp(path.join(parent, 'browser-'));
  const configs = {
    base: buildConfig(base, path.join(scratch, 'base')),
    candidate: buildConfig(candidate, path.join(scratch, 'candidate')),
  };
  const servers = {};
  let browser;
  const close = async () => {
    const results = await Promise.allSettled([
      browser?.close(),
      ...Object.values(servers).map((server) => server.close()),
    ]);
    if (path.dirname(scratch) !== parent)
      throw Error('Browser build directory is outside the report directory.');
    await rm(scratch, { recursive: true, force: true });
    const failed = results.find((result) => result.status === 'rejected');
    if (failed) throw failed.reason;
  };

  try {
    await buildSide(configs.base, parent, 'base');
    await buildSide(configs.candidate, parent, 'candidate');
    servers.base = await preview(configs.base);
    servers.candidate = await preview(configs.candidate);
    browser = await firefox.launch({ headless: true, timeout: 15_000 });
    return {
      name: `Firefox ${browser.version()}`,
      cpuNote: 'Firefox browser CPU is unavailable through Playwright.',
      measure: (side) => measureBrowserTurns(browser, servers[side].resolvedUrls.local[0]),
      close,
    };
  } catch (error) {
    try {
      await close();
    } catch (cleanupError) {
      throw new AggregateError(
        [error, cleanupError],
        `${error.message} Cleanup failed: ${cleanupError.message}`
      );
    }
    throw error;
  }
}
