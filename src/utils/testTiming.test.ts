import { afterEach, expect, it, vi } from 'vitest';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it.each([{}, { CI: 'true' }, { GITHUB_ACTIONS: 'true' }])(
  'runs one untimed sample in the regular test path (%j)',
  async (flags) => {
    vi.resetModules();
    vi.stubEnv('FOLIO_PERF_REPORT', Object.keys(flags).length ? '1' : undefined);
    vi.stubEnv('FOLIO_PERF_TIMING_ONLY', '1');
    vi.stubEnv('CI', flags.CI);
    vi.stubEnv('GITHUB_ACTIONS', flags.GITHUB_ACTIONS);
    const { timingOnly, workloadSamples, startTiming, reportWorkload } =
      await import('./testTiming');
    const cpu = vi.spyOn(process, 'cpuUsage');
    const info = vi.spyOn(console, 'info');
    expect(timingOnly).toBe(false);
    expect(workloadSamples(5)).toEqual([1]);
    expect(startTiming(1)()).toBeUndefined();
    reportWorkload('sync', 1, {});
    expect(cpu).not.toHaveBeenCalled();
    expect(info).not.toHaveBeenCalled();
  }
);

it('runs an untimed warmup followed by five measured samples locally', async () => {
  vi.resetModules();
  vi.stubEnv('FOLIO_PERF_REPORT', '1');
  vi.stubEnv('FOLIO_PERF_TIMING_ONLY', undefined);
  vi.stubEnv('CI', undefined);
  vi.stubEnv('GITHUB_ACTIONS', undefined);
  const { timingOnly, workloadSamples, startTiming } = await import('./testTiming');
  vi.spyOn(process.hrtime, 'bigint').mockReturnValueOnce(10_000n).mockReturnValueOnce(510_000n);
  vi.spyOn(process, 'cpuUsage')
    .mockReturnValueOnce({ user: 100, system: 0 })
    .mockReturnValueOnce({ user: 60, system: 40 });
  expect(timingOnly).toBe(false);
  expect(workloadSamples(5)).toEqual([0, 1, 2, 3, 4, 5]);
  expect(startTiming(0)()).toBeUndefined();
  expect(startTiming(1)()).toEqual({ cpuMs: 0.1, wallMs: 0.5 });
});
