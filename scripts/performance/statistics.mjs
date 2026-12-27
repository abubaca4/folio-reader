function median(values) {
  const ordered = values.toSorted((a, b) => a - b);
  const middle = Math.floor(ordered.length / 2);
  return (ordered[middle] + ordered[Math.ceil(ordered.length / 2) - 1]) / 2;
}

export function summarizeTimings(values) {
  if (!values.length || !values.every(Number.isFinite)) throw Error('Invalid timing samples.');
  const middle = median(values);
  return { median: middle, mad: median(values.map((value) => Math.abs(value - middle))) };
}
