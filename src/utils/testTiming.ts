const reportEnabled =
  process.env.FOLIO_PERF_REPORT === '1' && !process.env.CI && !process.env.GITHUB_ACTIONS;

export const timingOnly = reportEnabled && process.env.FOLIO_PERF_TIMING_ONLY === '1';

export function startTiming() {
  if (!reportEnabled) return () => undefined;
  const wall = process.hrtime.bigint();
  const cpu = process.cpuUsage();
  return () => {
    const wallMs = Number(process.hrtime.bigint() - wall) / 1e6;
    const { user, system } = process.cpuUsage(cpu);
    return { wallMs: Math.round(wallMs * 1e3) / 1e3, cpuMs: (user + system) / 1e3 };
  };
}

export function reportWorkload(name: string, counters: Record<string, unknown>) {
  if (reportEnabled) console.info(`[performance] ${name} ${JSON.stringify(counters)}`);
}
