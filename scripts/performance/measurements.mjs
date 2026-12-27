const repetitions = 3;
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
      const deltaMs = median(candidate.map((value, index) => value - base[index]));
      const cpu = name.toLowerCase().endsWith('cpums');
      const ratio = cpu ? floors.cpuRatio : floors.wallRatio;
      const absoluteMs = cpu ? floors.cpuMs : floors.wallMs;
      const slowdown = (!cpu || baseMs > 0) && deltaMs >= absoluteMs && deltaMs >= baseMs * ratio;
      return [name, { baseMs, candidateMs, deltaMs, slowdown }];
    })
  );
}

const workloads = {
  paginated: ['open', 'turn'],
  continuous: ['open', 'scroll'],
  illustrated: ['open', 'navigation'],
  sync: ['idle', 'burst'],
};

export function parseTimings(stdout) {
  const profiles = new Map(
    [...stdout.matchAll(/^\[performance\] (\w+) (\{[^\r\n]*\})/gm)].map(([, name, data]) => [
      name,
      JSON.parse(data).timings,
    ])
  );
  const metrics = {};
  for (const [name, operations] of Object.entries(workloads)) {
    for (const operation of operations) {
      const timing = profiles.get(name)?.[operation];
      if (!valid(timing?.cpuMs) || !valid(timing?.wallMs))
        throw Error(`Missing CPU or wall timing for ${name}.${operation}.`);
      metrics[`${name}.${operation}.cpuMs`] = timing.cpuMs;
      metrics[`${name}.${operation}.wallMs`] = timing.wallMs;
    }
  }
  return metrics;
}
