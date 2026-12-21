import { readFile } from 'node:fs/promises';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';
import { join } from 'node:path';
import { load } from './adapter.mjs';
import { describe, differences, errorDetails, fingerprint, sha256 } from './output.mjs';
import { assessTimings, timingCandidates } from './timing.mjs';

async function readSource(root, path) {
  try {
    const bytes = await readFile(join(root, path));
    return { bytes, sha256: sha256(bytes) };
  } catch (error) {
    return { readError: errorDetails(error) };
  }
}

async function parsePair(parse, path, bytes, reverse) {
  const pair = {};
  for (const side of reverse ? ['new', 'old'] : ['old', 'new']) {
    pair[side] = await parse(side, path, bytes);
  }
  return pair;
}

function summarize({ output, ms, parserMs, lazyMs }) {
  return { ms, parserMs, lazyMs, outputSha256: fingerprint(output), ...describe(output) };
}

function succeeded(output) {
  return (
    output.status === 'ok' &&
    !output.failed &&
    !output.failedChecks?.length &&
    Number.isFinite(output.ms) &&
    Number.isFinite(output.parserMs) &&
    Number.isFinite(output.lazyMs)
  );
}

async function compare(parse, path, bytes, reverse) {
  const pair = await parsePair(parse, path, bytes, reverse);
  const old = summarize(pair.old);
  const current = summarize(pair.new);
  return {
    old,
    new: current,
    order: reverse ? ['new', 'old'] : ['old', 'new'],
    differences:
      old.outputSha256 === current.outputSha256
        ? []
        : differences(pair.old.output, pair.new.output),
    timingCandidates: succeeded(old) && succeeded(current) ? timingCandidates(old, current) : [],
  };
}

async function confirm(parse, path, bytes, expectedOutputs) {
  const pairs = [];
  for (const reverse of [false, true, false]) {
    const pair = await parsePair(parse, path, bytes, reverse);
    pairs.push({
      order: reverse ? ['new', 'old'] : ['old', 'new'],
      old: summarize(pair.old),
      new: summarize(pair.new),
    });
  }
  const comparable = pairs.every((pair) =>
    ['old', 'new'].every(
      (side) => succeeded(pair[side]) && pair[side].outputSha256 === expectedOutputs[side]
    )
  );
  if (!comparable) return { pairs, confirmationError: 'Repeat failed or parser output changed' };
  return { pairs, timings: assessTimings(pairs) };
}

async function processFile(parse, root, { path, reverse, expectedSha256, expectedOutputs }) {
  const source = await readSource(root, path);
  if (source.readError) return source;
  const details = { size: source.bytes.length, sha256: source.sha256 };
  if (expectedSha256 && source.sha256 !== expectedSha256)
    return { ...details, sourceChanged: true };
  const result = expectedSha256
    ? await confirm(parse, path, source.bytes, expectedOutputs)
    : await compare(parse, path, source.bytes, reverse);
  return { ...details, ...result };
}

async function startWorker() {
  const { paths, root } = workerData;
  const parse = await load(paths);
  parentPort.on('message', async (request) => {
    try {
      parentPort.postMessage(await processFile(parse, root, request));
    } catch (error) {
      parentPort.postMessage({ workerError: errorDetails(error) });
    }
  });
}

if (!isMainThread) await startWorker();

export async function withWorker(workerData, processRequests) {
  const worker = new Worker(new URL('./worker.mjs', import.meta.url), { workerData });
  try {
    return await processRequests(
      (request) =>
        new Promise((resolve, reject) => {
          function cleanup() {
            worker.off('message', onMessage);
            worker.off('error', onError);
            worker.off('exit', onExit);
          }
          function onMessage(message) {
            cleanup();
            resolve(message);
          }
          function onError(error) {
            cleanup();
            reject(error);
          }
          function onExit(code) {
            onError(new Error(`Comparison worker exited with code ${code}`));
          }
          worker.once('message', onMessage);
          worker.once('error', onError);
          worker.once('exit', onExit);
          worker.postMessage(request);
        })
    );
  } finally {
    await worker.terminate();
  }
}
