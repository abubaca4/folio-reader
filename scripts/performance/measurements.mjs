import sampleSizes from './sampleSizes.json' with { type: 'json' };
import { summarizeTimings } from './statistics.mjs';

const { nodeQuickRepeats, nodeReaderRepeats, nodeSyncChapterUpdates, nodeSyncIdleChecks } =
  sampleSizes;
const repetitions = 5;
const minimumPositivePairs = 4;
const units = ['cpuMs', 'wallMs'];
const floors = {
  cpuMs: process.platform === 'win32' ? 20 : 5,
  wallMs: 5,
  cpuRatio: 0.2,
  wallRatio: 0.3,
};

export async function collectPairs(measure) {
  const warmupBase = await measureSide(measure, 'base', 'warmup');
  const names = Object.keys(warmupBase);
  const sample = async (side, label) => {
    const timings = await measureSide(measure, side, label);
    if (
      Object.keys(timings).length !== names.length ||
      !names.every((name) => Object.hasOwn(timings, name))
    ) {
      throw Error(`Unexpected metrics at ${label}-${side}.`);
    }
    return timings;
  };
  const warmup = { base: warmupBase, candidate: await sample('candidate', 'warmup') };
  const pairs = [];
  for (let index = 1; index <= repetitions; index++) {
    const label = `pair-${index}`;
    pairs.push({ base: await sample('base', label), candidate: await sample('candidate', label) });
  }
  return { warmup, pairs, metrics: summarizePairs(pairs) };
}

function valid(value) {
  return Number.isFinite(value) && value >= 0;
}

async function measureSide(measure, side, label) {
  const timings = await measure(side, label);
  if (!timings || !Object.keys(timings).length || !Object.values(timings).every(valid))
    throw Error(`Invalid or missing timing at ${label}-${side}.`);
  return timings;
}

export function summarizePairs(pairs) {
  if (pairs.length !== repetitions) throw Error(`Expected ${repetitions} timing pairs.`);
  const names = new Set(
    pairs.flatMap(({ base, candidate }) => [...Object.keys(base), ...Object.keys(candidate)])
  );
  if (!names.size) throw Error('No timing measurements were recorded.');
  return Object.fromEntries(
    [...names].map((name) => {
      const base = pairs.map((pair) => pair.base[name]);
      const candidate = pairs.map((pair) => pair.candidate[name]);
      if (![...base, ...candidate].every(valid)) throw Error(`Invalid or missing timing: ${name}.`);
      const { median: baseMs, mad: baseMadMs } = summarizeTimings(base);
      const { median: candidateMs, mad: candidateMadMs } = summarizeTimings(candidate);
      const deltas = candidate.map((value, index) => value - base[index]);
      const { median: deltaMs, mad: deltaMadMs } = summarizeTimings(deltas);
      const positivePairs = deltas.filter((delta) => delta > 0).length;
      const cpu = name.toLowerCase().endsWith('cpums');
      const ratio = cpu ? floors.cpuRatio : floors.wallRatio;
      const absoluteMs = cpu ? floors.cpuMs : floors.wallMs;
      const slowdown =
        positivePairs >= minimumPositivePairs &&
        (!cpu || baseMs > 0) &&
        deltaMs >= absoluteMs &&
        deltaMs >= baseMs * ratio;
      return [
        name,
        {
          baseMs,
          baseMadMs,
          candidateMs,
          candidateMadMs,
          deltaMs,
          deltaMadMs,
          positivePairs,
          slowdown,
        },
      ];
    })
  );
}

const workloads = {
  paginated: ['open', 'turn'],
  continuous: ['open', 'scroll'],
  illustrated: ['open', 'navigation'],
  sync: ['idle', 'burst'],
};

function parseSamples(stdout, readerRepeats, syncRepeats) {
  const profiles = Map.groupBy(
    stdout.matchAll(/^\[performance\] (\w+) (\{[^\r\n]*\})/gm),
    ([, name]) => name
  );
  return Object.fromEntries(
    Object.keys(workloads).map((name) => {
      const records = profiles.get(name) ?? [];
      const repeats = name === 'sync' ? syncRepeats : readerRepeats;
      if (records.length !== repeats + 1)
        throw Error(
          `Expected one ${name} warmup and ${repeats} ${name} samples, got ${records.length} records.`
        );
      const samples = records.map(([, , data]) => JSON.parse(data));
      const [warmup, ...measured] = samples;
      if (warmup.sample !== 0 || !measured.every(({ sample }, index) => sample === index + 1))
        throw Error(`Invalid or missing ${name} warmup or sample sequence.`);
      return [name, measured];
    })
  );
}

function operationTimings(name, operation, samples) {
  const timings = samples.map((sample) => sample.timings?.[operation]);
  if (!timings.every((timing) => valid(timing?.cpuMs) && valid(timing?.wallMs)))
    throw Error(`Missing CPU or wall timing for ${name}.${operation}.`);
  return timings;
}

export function parseTimings(stdout) {
  const profiles = parseSamples(stdout, nodeReaderRepeats, 1);
  const [{ idleChecks, chapterUpdates }] = profiles.sync;
  if (idleChecks !== nodeSyncIdleChecks || chapterUpdates !== nodeSyncChapterUpdates)
    throw Error('Incomplete sync timing batch.');
  const metrics = {};
  for (const [name, operations] of Object.entries(workloads)) {
    for (const operation of operations) {
      const timings = operationTimings(name, operation, profiles[name]);
      for (const unit of units) {
        metrics[`${name}.${operation}.${unit}`] = timings.reduce(
          (total, timing) => total + timing[unit],
          0
        );
      }
    }
  }
  return metrics;
}

export function summarizeWorkloads(stdout) {
  const profiles = parseSamples(stdout, nodeQuickRepeats, nodeQuickRepeats);
  return Object.fromEntries(
    Object.entries(workloads).map(([name, operations]) => {
      const samples = profiles[name];
      const { sample: _sample, timings: _timings, ...counters } = samples[0];
      const timings = Object.fromEntries(
        operations.map((operation) => {
          const measurements = operationTimings(name, operation, samples);
          const stats = units.map((unit) => [
            unit,
            summarizeTimings(measurements.map((timing) => timing[unit])),
          ]);
          return [operation, Object.fromEntries(stats)];
        })
      );
      return [name, { timings, counters }];
    })
  );
}
