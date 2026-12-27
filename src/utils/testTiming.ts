export const reportEnabled =
  process.env.FOLIO_PERF_REPORT === '1' && !process.env.CI && !process.env.GITHUB_ACTIONS;

export const timingOnly = reportEnabled && process.env.FOLIO_PERF_TIMING_ONLY === '1';

export function workloadSamples(measured: number) {
  return reportEnabled ? Array.from({ length: measured + 1 }, (_, index) => index) : [1];
}

export function startTiming(sample: number) {
  if (!reportEnabled || sample === 0) return () => undefined;
  const wall = process.hrtime.bigint();
  const cpu = process.cpuUsage();
  return () => {
    const wallMs = Number(process.hrtime.bigint() - wall) / 1e6;
    const { user, system } = process.cpuUsage(cpu);
    return { wallMs: Math.round(wallMs * 1e3) / 1e3, cpuMs: (user + system) / 1e3 };
  };
}

export function reportWorkload(name: string, sample: number, counters: Record<string, unknown>) {
  if (reportEnabled)
    console.info(`[performance] ${name} ${JSON.stringify({ sample, ...counters })}`);
}
