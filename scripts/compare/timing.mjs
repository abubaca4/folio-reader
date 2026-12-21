const metrics = ['ms', 'parserMs', 'lazyMs'];

function slower(old, current) {
  return (
    Number.isFinite(old) && Number.isFinite(current) && current - old >= 20 && current >= old * 1.3
  );
}

export function timingCandidates(old, current) {
  return metrics.filter((metric) => slower(old[metric], current[metric]));
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

function measure(pairs, metric) {
  const old = median(pairs.map((pair) => pair.old[metric]));
  const current = median(pairs.map((pair) => pair.new[metric]));
  const delta = median(pairs.map((pair) => pair.new[metric] - pair.old[metric]));
  const ratios = pairs.map((pair) =>
    pair.old[metric] > 0 ? pair.new[metric] / pair.old[metric] : Number.NaN
  );
  const ratio = median(ratios);
  return {
    old,
    new: current,
    delta,
    ratio,
    confirmed: slower(old, current) && delta >= 20 && ratio >= 1.3,
  };
}

export function assessTimings(pairs) {
  return Object.fromEntries(metrics.map((metric) => [metric, measure(pairs, metric)]));
}
