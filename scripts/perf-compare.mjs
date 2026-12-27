import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { collectPairs, parseTimings } from './performance/measurements.mjs';
import sampleSizes from './performance/sampleSizes.json' with { type: 'json' };
import { prepareSources, selectSources } from './performance/snapshots.mjs';

const cwd = fileURLToPath(new URL('../', import.meta.url));
const run = promisify(execFile);

class TimingTimeout extends Error {}

function options(args) {
  const parsed = { noBrowser: false, requestedBase: undefined };
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === '--no-browser') parsed.noBrowser = true;
    else if (arg === '--base' && !parsed.requestedBase && args[index + 1]?.match(/^[^-]/)) {
      parsed.requestedBase = args[++index];
    } else throw Error('Usage: node scripts/perf-compare.mjs [--base <rev>] [--no-browser]');
  }
  return parsed;
}

async function measureNode(source, dir, label) {
  const args = [
    'scripts/run-tests-with-timeout.mjs',
    'src/reader/performance/reading.test.ts',
    'src/sync/performance/sync.test.ts',
    '--disableConsoleIntercept',
    '--maxWorkers=1',
    '--pool=forks',
  ];
  let output;
  try {
    output = await run(process.execPath, args, {
      cwd,
      env: {
        ...process.env,
        FORCE_COLOR: '0',
        FOLIO_PERF_REPORT: '1',
        FOLIO_PERF_SOURCE: path.join(source, 'src'),
        FOLIO_PERF_TIMING_ONLY: '1',
      },
    });
    return parseTimings(output.stdout);
  } catch (error) {
    const log = path.join(dir, `node-${label}.log`);
    const { stdout = '', stderr = '' } = output ?? error;
    writeFileSync(log, stdout + stderr);
    const timedOut = error.code === 124;
    const Failure = timedOut ? TimingTimeout : Error;
    const detail = timedOut ? 'timed out' : 'failed';
    throw new Failure(`Node measurement ${detail} at ${label}. See ${path.relative(cwd, log)}.`, {
      cause: error,
    });
  }
}

async function measureBrowser(browser, side, label) {
  try {
    return await browser.measure(side);
  } catch (error) {
    if (
      error.name === 'TimeoutError' ||
      error.message?.startsWith('Timed out waiting for the paginated reader')
    ) {
      throw new TimingTimeout(
        `Browser measurement timed out at ${label}-${side}. ${error.message}`,
        {
          cause: error,
        }
      );
    }
    throw error;
  }
}

async function compareBrowser(paths, dir, checked) {
  const { prepareBrowser } = await import('./performance/browser.mjs');
  const browser = await prepareBrowser({ ...paths, dir });
  if (browser.unavailable) return { skipped: browser.unavailable };
  try {
    console.log(`Measuring ${browser.name} page turns. ${browser.cpuNote}`);
    const result = await collectPairs(
      checked((side, label) => measureBrowser(browser, side, label))
    );
    return { name: browser.name, cpuNote: browser.cpuNote, ...result };
  } finally {
    await browser.close();
  }
}

function printRerun(base, noBrowser) {
  const flags = noBrowser ? ' --no-browser' : '';
  console.log('Was the PC busy? When it is idle, please rerun:');
  console.log(`  npm run --silent perf:compare -- --base ${base}${flags}`);
}

function printResult(report) {
  const metrics = {
    ...report.node.metrics,
    ...report.browser.metrics,
  };
  if (report.browser.skipped) console.log(`Browser skipped. ${report.browser.skipped}`);
  const slower = Object.entries(metrics).filter(([, result]) => result.slowdown);
  if (!slower.length)
    console.log(`No slowdown advisory across ${Object.keys(metrics).length} metrics.`);
  for (const [name, { deltaMs }] of slower) {
    console.log(
      `Slowdown advisory for ${name}. Paired median increased by ${deltaMs.toFixed(1)} ms.`
    );
  }
  return slower.length > 0;
}

async function compare({ requestedBase, noBrowser }) {
  const sources = selectSources(cwd, requestedBase);
  const results = path.join(cwd, 'test-results');
  mkdirSync(results, { recursive: true });
  const dir = mkdtempSync(path.join(results, 'perf-compare-'));
  const scratch = path.join(dir, 'sources');
  const report = { version: 2, sources, nodeVersion: process.version, sampleSizes };
  const signal = new AbortController();
  const interrupt = () => signal.abort();
  const checked = (measure) => (side, label) => {
    signal.signal.throwIfAborted();
    return measure(side, label);
  };
  process.once('SIGINT', interrupt);
  try {
    mkdirSync(scratch);
    const paths = prepareSources(cwd, scratch, sources);
    const candidate = sources.workingTree ? 'working tree' : sources.head.slice(0, 12);
    console.log(
      `Measuring Node CPU and elapsed time for ${sources.base.slice(0, 12)} vs ${candidate}.`
    );
    report.node = await collectPairs(
      checked((side, label) => measureNode(paths[side], dir, `${label}-${side}`))
    );
    report.browser = noBrowser
      ? { skipped: 'Disabled by --no-browser.' }
      : await compareBrowser(paths, dir, checked);
    signal.signal.throwIfAborted();
    if (printResult(report)) printRerun(sources.base, noBrowser);
    return 0;
  } catch (error) {
    console.error(`Performance comparison incomplete. ${error.message}`);
    if (signal.signal.aborted) return 130;
    report.error = error.message;
    if (error instanceof TimingTimeout) printRerun(sources.base, noBrowser);
    return 1;
  } finally {
    process.removeListener('SIGINT', interrupt);
    rmSync(scratch, { recursive: true, force: true });
    const reportFile = path.join(dir, 'report.json');
    writeFileSync(reportFile, JSON.stringify(report) + '\n');
    console.log(`Report: ${path.relative(cwd, reportFile)}`);
  }
}

export async function runComparison(args) {
  if (process.env.CI || process.env.GITHUB_ACTIONS) {
    console.log('Skipped local performance comparison in CI.');
    return 0;
  }
  try {
    return await compare(options(args));
  } catch (error) {
    console.error(`Performance comparison incomplete. ${error.message}`);
    return 1;
  }
}

if (import.meta.main) process.exitCode = await runComparison(process.argv.slice(2));
