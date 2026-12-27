import sampleSizes from './sampleSizes.json' with { type: 'json' };

const { nodeReaderRepeats, nodeSyncChapterUpdates, nodeSyncIdleChecks } = sampleSizes;
const repetitions = 5;
const minimumPositivePairs = 4;
const floors = {
  cpuMs: process.platform === 'win32' ? 20 : 5,
  wallMs: 5,
  cpuRatio: 0.2,
  wallRatio: 0.3,
};

export async function collectPairs(measure) {
  const sample = async (label) => ({
    base: await measure('base', label),
    candidate: await measure('candidate', label),
  });
  const warmup = await sample('warmup');
  const pairs = [];
  for (let index = 0; index < repetitions; index++) pairs.push(await sample(`pair-${index + 1}`));
  return { warmup, pairs, metrics: summarizePairs(pairs) };
}

function median(values) {
  const ordered = values.toSorted((a, b) => a - b);
  const middle = Math.floor(ordered.length / 2);
  return (ordered[middle] + ordered[Math.ceil(ordered.length / 2) - 1]) / 2;
}

function valid(value) {
  return Number.isFinite(value) && value >= 0;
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
      const baseMs = median(base);
      const candidateMs = median(candidate);
      const deltas = candidate.map((value, index) => value - base[index]);
      const deltaMs = median(deltas);
      const positivePairs = deltas.filter((delta) => delta > 0).length;
      const cpu = name.toLowerCase().endsWith('cpums');
      const ratio = cpu ? floors.cpuRatio : floors.wallRatio;
      const absoluteMs = cpu ? floors.cpuMs : floors.wallMs;
      const slowdown =
        positivePairs >= minimumPositivePairs &&
        (!cpu || baseMs > 0) &&
        deltaMs >= absoluteMs &&
        deltaMs >= baseMs * ratio;
      return [name, { baseMs, candidateMs, deltaMs, positivePairs, slowdown }];
    })
  );
}

const workloads = {
  paginated: { operations: ['open', 'turn'], repeats: nodeReaderRepeats },
  continuous: { operations: ['open', 'scroll'], repeats: nodeReaderRepeats },
  illustrated: { operations: ['open', 'navigation'], repeats: nodeReaderRepeats },
  sync: { operations: ['idle', 'burst'], repeats: 1 },
};

export function parseTimings(stdout) {
  const profiles = Map.groupBy(
    stdout.matchAll(/^\[performance\] (\w+) (\{[^\r\n]*\})/gm),
    ([, name]) => name
  );
  const metrics = {};
  for (const [name, { operations, repeats }] of Object.entries(workloads)) {
    const records = profiles.get(name) ?? [];
    if (records.length !== repeats)
      throw Error(`Expected ${repeats} ${name} samples, got ${records.length}.`);
    const samples = records.map(([, , data]) => JSON.parse(data));
    if (name === 'sync') {
      const [{ idleChecks, chapterUpdates }] = samples;
      if (idleChecks !== nodeSyncIdleChecks || chapterUpdates !== nodeSyncChapterUpdates)
        throw Error('Incomplete sync timing batch.');
    }
    for (const operation of operations) {
      const timings = samples.map((sample) => sample.timings?.[operation]);
      if (!timings.every((timing) => valid(timing?.cpuMs) && valid(timing?.wallMs)))
        throw Error(`Missing CPU or wall timing for ${name}.${operation}.`);
      for (const unit of ['cpuMs', 'wallMs']) {
        metrics[`${name}.${operation}.${unit}`] = timings.reduce(
          (total, timing) => total + timing[unit],
          0
        );
      }
    }
  }
  return metrics;
}
