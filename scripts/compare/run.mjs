import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readdir, readFile, realpath } from 'node:fs/promises';
import { availableParallelism } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { prepare } from './adapter.mjs';
import { createReport } from './report.mjs';
import { withWorker } from './worker.mjs';

const repository = resolve(import.meta.dirname, '../..');
const oldCommit = 'bb8a1597659b12c73f6419971457efb8b922941c';

async function* files(root, prefix = '') {
  const entries = await readdir(join(root, prefix), { withFileTypes: true });
  entries.sort((a, b) => (a.name < b.name ? -1 : Number(a.name > b.name)));
  for (const entry of entries) {
    const path = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) yield* files(root, path);
    if (entry.isFile() || entry.isSymbolicLink()) yield path;
  }
}

async function workingTreeDigest() {
  const digest = createHash('sha256');
  for await (const path of sourceFiles()) {
    const bytes = await readFile(join(repository, path));
    digest.update(`${path}\0${bytes.length}\0`).update(bytes);
  }
  return digest.digest('hex');
}

async function* sourceFiles() {
  yield 'package-lock.json';
  yield* files(repository, 'src');
  yield* files(repository, relative(repository, import.meta.dirname).replaceAll('\\', '/'));
}

async function identity(root, jobs) {
  const head = execFileSync('git', ['rev-parse', 'HEAD'], {
    cwd: repository,
    encoding: 'utf8',
  }).trim();
  return {
    version: 1,
    startedAt: new Date().toISOString(),
    root,
    jobs,
    node: process.version,
    platform: process.platform,
    parsers: {
      old: { commit: oldCommit },
      new: { head, sourceSha256: await workingTreeDigest() },
    },
  };
}

async function processFiles(workerData, jobs, inputs, visit) {
  let index = 0;
  async function compareFiles(send) {
    while (index < inputs.length) {
      const current = index++;
      await visit(send, inputs[current], current);
    }
  }
  const workers = Array.from({ length: Math.min(jobs, inputs.length) }, () =>
    withWorker(workerData, compareFiles)
  );
  const settled = await Promise.allSettled(workers);
  const failures = settled.filter((result) => result.status === 'rejected');
  if (failures.length) {
    throw new AggregateError(
      failures.map((failure) => failure.reason),
      'Comparison workers failed'
    );
  }
}

async function run(root, jobs) {
  const inputs = await Array.fromAsync(files(root));
  const parserIdentity = await identity(root, jobs);
  const report = await createReport(
    join(repository, 'test-results'),
    inputs.length,
    parserIdentity
  );
  console.log(`Comparing ${inputs.length} files with ${jobs} workers. Report: ${report.directory}`);
  let complete = false;
  try {
    const workerData = { paths: await prepare(), root };
    await processFiles(workerData, jobs, inputs, async (send, path, index) => {
      await report.file(path, await send({ path, reverse: index % 2 === 1 }));
    });
    await processFiles(
      workerData,
      Math.min(jobs, 4),
      report.candidates,
      async (send, candidate) => {
        await report.confirmation(candidate.path, await send(candidate));
      }
    );
    complete = parserIdentity.parsers.new.sourceSha256 === (await workingTreeDigest());
    if (!complete) throw new Error('Comparison inputs changed during the run. Start a fresh run.');
  } finally {
    const summary = await report.close(complete);
    const { completed, byDisposition, confirmedSlowdowns, confirmationFailures } = summary;
    console.log(
      JSON.stringify({ completed, byDisposition, confirmedSlowdowns, confirmationFailures })
    );
    if (byDisposition.uncompared || confirmationFailures) process.exitCode = 1;
  }
}

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: { jobs: { type: 'string' }, help: { type: 'boolean', short: 'h' } },
});
const jobs = values.jobs === undefined ? Math.min(4, availableParallelism()) : Number(values.jobs);
const usage = 'Usage: node scripts/compare/run.mjs <books-directory> [--jobs <positive integer>]';
if (values.help) {
  console.log(usage);
} else if (positionals.length !== 1 || !Number.isSafeInteger(jobs) || jobs < 1) {
  console.error(usage);
  process.exitCode = 1;
} else {
  await run(await realpath(positionals[0]), jobs);
}
