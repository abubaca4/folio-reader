import { mkdir, mkdtemp, open, writeFile } from 'node:fs/promises';
import { basename, extname, join } from 'node:path';

function disposition(record) {
  if (record.readError || record.workerError) return 'uncompared';
  if (record.old.failed || record.new.failed) return 'parser-error';
  if (record.old.failedChecks?.length || record.new.failedChecks?.length) return 'oracle-failure';
  if (record.old.outputSha256 !== record.new.outputSha256) return 'different';
  if (record.old.status === 'unsupported') return 'unsupported';
  return 'equal';
}

function increment(counts, key) {
  counts[key] = (counts[key] ?? 0) + 1;
}

export async function createReport(reportRoot, total, identity) {
  await mkdir(reportRoot, { recursive: true });
  const directory = await mkdtemp(join(reportRoot, 'library-compare-'));
  const checkpoint = await open(join(directory, 'files.jsonl'), 'ax');
  const summary = {
    ...identity,
    total,
    completed: 0,
    byDisposition: {},
    byExtension: Object.create(null),
    candidateFiles: 0,
    confirmationFiles: 0,
    confirmationFailures: 0,
    confirmedSlowdowns: 0,
  };
  const candidates = [];
  let pendingWrite = Promise.resolve();
  function write(record) {
    const line = `${JSON.stringify(record)}\n`;
    pendingWrite = pendingWrite.then(() => checkpoint.appendFile(line));
    return pendingWrite;
  }
  async function file(path, result) {
    const extension = basename(path).toLowerCase().endsWith('.fb2.zip')
      ? '.fb2.zip'
      : extname(path).toLowerCase() || '(none)';
    const record = { type: 'file', path, extension, disposition: disposition(result), ...result };
    await write(record);
    summary.completed++;
    increment(summary.byDisposition, record.disposition);
    const counts = (summary.byExtension[extension] ??= {});
    increment(counts, record.disposition);
    if (result.timingCandidates?.length) {
      candidates.push({
        path,
        expectedSha256: result.sha256,
        expectedOutputs: { old: result.old.outputSha256, new: result.new.outputSha256 },
      });
    }
    if (record.disposition !== 'equal' && record.disposition !== 'unsupported') {
      console.log(JSON.stringify(record));
    }
  }
  async function confirmation(path, result) {
    const record = { type: 'confirmation', path, ...result };
    await write(record);
    summary.confirmationFiles++;
    const confirmed = Object.values(result.timings ?? {}).some((timing) => timing.confirmed);
    if (confirmed) summary.confirmedSlowdowns++;
    if (!result.timings) summary.confirmationFailures++;
    if (confirmed || !result.timings) console.log(JSON.stringify(record));
  }
  async function close(finished) {
    await checkpoint.close();
    summary.candidateFiles = candidates.length;
    const complete =
      finished &&
      summary.completed === total &&
      !summary.byDisposition.uncompared &&
      !summary.confirmationFailures;
    await writeFile(
      join(directory, 'summary.json'),
      `${JSON.stringify({ ...summary, complete }, null, 2)}\n`
    );
    return summary;
  }
  try {
    await write({ type: 'run', total, ...identity });
  } catch (error) {
    await checkpoint.close();
    throw error;
  }
  return { directory, candidates, file, confirmation, close };
}
