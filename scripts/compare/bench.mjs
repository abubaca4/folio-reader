import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { version as esbuildVersion } from 'esbuild';
import terserPackage from 'terser/package.json' with { type: 'json' };
import { loadInput, prepareInputApi, selectInputs } from './bench-input.mjs';

const repository = resolve(import.meta.dirname, '../..');
const groups = {
  pair: ['old', 'current'],
  all: ['old', 'current', 'off', 'single', 'short', 'inline'],
};
const usage =
  'Usage: node scripts/compare/bench.mjs <books-directory> <files.jsonl> [--variants pair|all] [--samples N]';

function distribution(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  const median = sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
  return { median, min: sorted[0], max: sorted.at(-1) };
}

function rotatedOrder(names, round) {
  const offset = round % names.length;
  const order = [...names.slice(offset), ...names.slice(0, offset)];
  return Math.floor(round / names.length) % 2 === 0 ? order : order.reverse();
}

async function measureRound(variants, source, order, expectedHash) {
  const round = { order, results: {} };
  for (const name of order) {
    const { ms, hash } = await variants[name](source);
    if (!Number.isFinite(ms) || ms < 0 || !/^[a-f0-9]{64}$/.test(hash)) {
      throw new Error(`Invalid measurement for ${name}`);
    }
    round.results[name] = { ms, hash };
    expectedHash ??= hash;
    if (hash !== expectedHash) throw new Error(`Parser output differs for ${name}`);
  }
  return { round, expectedHash };
}

function comparisons(names, rounds) {
  return Object.fromEntries(
    names
      .filter((name) => name !== 'current')
      .map((name) => {
        const delta = distribution(
          rounds.map(({ results }) => results[name].ms - results.current.ms)
        );
        return [
          name,
          {
            deltaFromCurrentMs: delta,
            result: delta.median < 0 ? 'faster' : delta.median > 0 ? 'slower' : 'unchanged',
          },
        ];
      })
  );
}

async function measureFile(variants, source, order, samples) {
  const warmup = await measureRound(variants, source, order);
  const rounds = [];
  for (let index = 0; index < samples; index++) {
    const { round } = await measureRound(
      variants,
      source,
      rotatedOrder(order, index + 1),
      warmup.expectedHash
    );
    rounds.push(round);
  }
  return {
    warmup: warmup.round,
    rounds,
    timings: Object.fromEntries(
      order.map((name) => [name, distribution(rounds.map(({ results }) => results[name].ms))])
    ),
    comparisons: comparisons(order, rounds),
  };
}

function formatResults(coverage, files, names) {
  return Object.fromEntries(
    Object.entries(coverage).map(([format, counts]) => {
      const measured = files.filter((file) => file.format === format && file.timings);
      const variants = Object.fromEntries(
        names.map((name) => [
          name,
          measured.length ? distribution(measured.map((file) => file.timings[name].median)) : null,
        ])
      );
      return [format, { ...counts, measured: measured.length, fileMedianMs: variants }];
    })
  );
}

async function run(books, checkpoint, names, samples) {
  const reportRoot = join(repository, 'test-results');
  await mkdir(reportRoot, { recursive: true });
  const directory = await mkdtemp(join(reportRoot, 'parser-bench-'));
  const reportPath = join(directory, 'report.json');
  const api = await prepareInputApi(directory, repository);
  const { selected, coverage, excluded, checkpointRun } = await selectInputs(checkpoint, api);
  const head = execFileSync('git', ['rev-parse', 'HEAD'], {
    cwd: repository,
    encoding: 'utf8',
  }).trim();
  const { prepareMemory } = await import('./memory.mjs');
  const variants = await prepareMemory(names);
  const files = [];
  console.log(`Benchmarking ${selected.length} selected books. Report: ${reportPath}`);
  for (const [index, item] of selected.entries()) {
    const file = { ...item };
    try {
      const source = await loadInput(books, item, api);
      const order = rotatedOrder(names, index);
      Object.assign(file, await measureFile(variants, source, order, samples));
    } catch (error) {
      file.error = error?.message ?? String(error);
    }
    files.push(file);
  }
  const complete = files.length > 0 && files.every((file) => file.timings);
  const report = {
    version: 1,
    complete,
    node: process.version,
    platform: process.platform,
    head,
    toolVersions: { esbuild: esbuildVersion, terser: terserPackage.version },
    checkpoint,
    checkpointRun,
    variants: names,
    artifacts: Object.fromEntries(
      Object.entries(variants).map(([name, measure]) => [name, measure.artifacts])
    ),
    samples,
    excluded,
    formats: formatResults(coverage, files, names),
    files,
  };
  await writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`);
  console.log(
    JSON.stringify({ selected: files.length, formats: report.formats, excluded, complete })
  );
  if (!complete) process.exitCode = 1;
}

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    variants: { type: 'string', default: 'pair' },
    samples: { type: 'string', default: '12' },
    help: { type: 'boolean', short: 'h' },
  },
});
const names = Object.hasOwn(groups, values.variants) ? groups[values.variants] : undefined;
const samples = Number(values.samples);
if (values.help) {
  console.log(usage);
} else if (
  positionals.length !== 2 ||
  !names ||
  !Number.isSafeInteger(samples) ||
  samples < 10 ||
  samples % names.length !== 0
) {
  console.error(`${usage}\nUse at least 10 samples and a multiple of the variant count.`);
  process.exitCode = 1;
} else {
  await run(await realpath(positionals[0]), await realpath(positionals[1]), names, samples);
}
