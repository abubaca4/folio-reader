// @vitest-environment node
import { writeFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runComparison } from '../perf-compare.mjs';
import { prepareBrowser } from '../performance/browser.mjs';
import { parseTimings, summarizeWorkloads } from '../performance/measurements.mjs';
import sampleSizes from '../performance/sampleSizes.json' with { type: 'json' };

const { runNode } = vi.hoisted(() => ({ runNode: vi.fn() }));
const base = '7a5070b7d7c3aea3a44b066d91ae4020f146d4b3';
const rerun = `  npm run --silent perf:compare -- --base ${base}`;

vi.mock('node:child_process', () => ({
  execFile: Object.assign(vi.fn(), { [Symbol.for('nodejs.util.promisify.custom')]: runNode }),
}));

vi.mock('node:fs', () => ({
  mkdirSync: vi.fn(),
  mkdtempSync: (prefix) => prefix + 'fixture',
  rmSync: vi.fn(),
  writeFileSync: vi.fn(),
}));

vi.mock('../performance/snapshots.mjs', () => ({
  selectSources: () => ({ base, head: 'abb611db1fc6', workingTree: false }),
  prepareSources: () => ({ base: 'base', candidate: 'candidate' }),
}));

vi.mock('../performance/browser.mjs', () => ({ prepareBrowser: vi.fn() }));

function nodeOutput({ cpuMs = 20, wallMs = 20, quick = false } = {}) {
  const timing = { cpuMs, wallMs };
  const output = {
    paginated: { open: timing, turn: timing },
    continuous: { open: timing, scroll: timing },
    illustrated: { open: timing, navigation: timing },
    sync: { idle: timing, burst: timing },
  };
  return {
    stdout: Object.entries(output)
      .flatMap(([name, timings]) => {
        const sync = name === 'sync';
        const counters =
          sync && !quick
            ? {
                timings,
                idleChecks: sampleSizes.nodeSyncIdleChecks,
                chapterUpdates: sampleSizes.nodeSyncChapterUpdates,
              }
            : { timings, operations: 10 };
        const repeats = quick
          ? sampleSizes.nodeQuickRepeats
          : sync
            ? 1
            : sampleSizes.nodeReaderRepeats;
        return [
          `[performance] ${name} {"sample":0,"operations":999}`,
          ...Array.from(
            { length: repeats },
            (_, index) =>
              `[performance] ${name} ${JSON.stringify({ sample: index + 1, ...counters })}`
          ),
        ];
      })
      .join('\n'),
  };
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv('CI', undefined);
  vi.stubEnv('GITHUB_ACTIONS', undefined);
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  runNode.mockResolvedValue(nodeOutput());
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe('Node timing output', () => {
  it('sums every reader repeat and keeps the total from each sync batch', () => {
    const { stdout } = nodeOutput();
    const metrics = parseTimings(stdout.replace('"cpuMs":20', '"cpuMs":0'));
    expect(metrics).toMatchObject({
      'paginated.open.cpuMs': 20 * (sampleSizes.nodeReaderRepeats - 1),
      'paginated.open.wallMs': 20 * sampleSizes.nodeReaderRepeats,
      'sync.idle.cpuMs': 20,
      'sync.burst.wallMs': 20,
    });
  });

  it('rejects missing and extra reader samples, incomplete sync work and missing timing fields', () => {
    const { stdout } = nodeOutput();
    const [warmup, first, ...remaining] = stdout.split('\n');
    expect(() => parseTimings([warmup, ...remaining].join('\n'))).toThrow(/paginated samples/);
    expect(() => parseTimings(`${stdout}\n${first}`)).toThrow(/paginated samples/);
    expect(() => parseTimings([first, first, ...remaining].join('\n'))).toThrow(
      /missing paginated warmup/
    );
    expect(() => parseTimings(stdout.replace(/"idleChecks":\d+/, '"idleChecks":1'))).toThrow(
      /Incomplete sync timing batch/
    );
    expect(() => parseTimings(stdout.replace('"cpuMs":20', '"cpuMs":null'))).toThrow(
      /paginated.open/
    );
  });

  it('uses only measured quick samples for median and MAD and shows a measured workload counter', () => {
    const { stdout } = nodeOutput({ quick: true });
    const varied = stdout.replace(
      /^(\[performance\] paginated \{"sample":)([1-5])(,.*)$/gm,
      (_, start, sample, tail) =>
        start + sample + tail.replaceAll(':20', `:${[19, 20, 21, 22, 400][sample - 1]}`)
    );
    const result = summarizeWorkloads(varied);
    expect(result.paginated).toEqual({
      timings: {
        open: { cpuMs: { median: 21, mad: 1 }, wallMs: { median: 21, mad: 1 } },
        turn: { cpuMs: { median: 21, mad: 1 }, wallMs: { median: 21, mad: 1 } },
      },
      counters: { operations: 10 },
    });
    const first = varied.split('\n')[0];
    expect(() => summarizeWorkloads(`${varied}\n${first}`)).toThrow(
      /Expected one paginated warmup/
    );
  });
});

describe('paired comparison command', () => {
  it('records a CPU-only increase without a slowdown advisory or rerun prompt', async () => {
    runNode.mockImplementation(async (_command, _args, { env }) =>
      nodeOutput({ cpuMs: env.FOLIO_PERF_SOURCE.startsWith('candidate') ? 80 : 20 })
    );
    const measure = vi.fn(async () => ({ turnWallMs: 20 }));
    prepareBrowser.mockResolvedValue({ measure, close: vi.fn() });
    expect(await runComparison([])).toBe(0);
    expect(console.log).toHaveBeenCalledWith(
      'No slowdown advisory across 9 elapsed metrics. Recorded 8 CPU metrics for diagnostics.'
    );
    expect(console.log).not.toHaveBeenCalledWith(expect.stringContaining('Slowdown advisory for'));
    expect(console.log).not.toHaveBeenCalledWith(expect.stringContaining('please rerun'));
    expect(console.log).not.toHaveBeenCalledWith(rerun);
    expect(console.error).not.toHaveBeenCalled();
    expect(runNode).toHaveBeenCalledTimes(12);
    expect(measure).toHaveBeenCalledTimes(12);
    const [, data] = writeFileSync.mock.lastCall;
    const { node } = JSON.parse(data);
    expect(node.pairs[0]).toMatchObject({
      base: { 'sync.idle.cpuMs': 20, 'sync.idle.wallMs': 20 },
      candidate: { 'sync.idle.cpuMs': 80, 'sync.idle.wallMs': 20 },
    });
    expect(node.metrics['sync.idle.cpuMs']).toMatchObject({
      baseMs: 20,
      candidateMs: 80,
      deltaMs: 60,
      deltaMadMs: 0,
      positivePairs: 5,
      slowdown: false,
    });
  });

  it('prints the Node elapsed slowdown and pinned Node-only rerun', async () => {
    runNode.mockImplementation(async (_command, _args, { env }) =>
      nodeOutput({ wallMs: env.FOLIO_PERF_SOURCE.startsWith('candidate') ? 40 : 20 })
    );
    expect(await runComparison(['--no-browser'])).toBe(0);
    expect(console.log).toHaveBeenCalledWith(
      'Slowdown advisory for sync.idle.wallMs. Paired median increased by 20.0 ms (MAD 0.0 ms).'
    );
    expect(console.log).toHaveBeenCalledWith(rerun + ' --no-browser');
    expect(console.error).not.toHaveBeenCalled();
    expect(prepareBrowser).not.toHaveBeenCalled();
  });

  it('prints the browser elapsed slowdown and pinned rerun', async () => {
    const measure = vi.fn(async (side) => ({ turnWallMs: side === 'base' ? 10 : 20 }));
    const close = vi.fn();
    prepareBrowser.mockResolvedValue({ measure, close });
    expect(await runComparison([])).toBe(0);
    expect(console.log).toHaveBeenCalledWith(
      'Slowdown advisory for turnWallMs. Paired median increased by 10.0 ms (MAD 0.0 ms).'
    );
    expect(console.log).toHaveBeenCalledWith(rerun);
    expect(console.error).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledOnce();
  });

  it.each([
    Object.assign(Error('Locator timed out'), { name: 'TimeoutError' }),
    Error('Timed out waiting for the paginated reader to present its next page.'),
  ])(
    'prints the pinned rerun and exits incomplete on a browser timing timeout',
    async (failure) => {
      const measure = vi.fn().mockRejectedValue(failure);
      const close = vi.fn();
      prepareBrowser.mockResolvedValue({ measure, close });
      expect(await runComparison([])).toBe(1);
      expect(console.log).toHaveBeenCalledWith('Was the PC busy? When it is idle, please rerun:');
      expect(console.log).toHaveBeenCalledWith(rerun);
      expect(console.error).toHaveBeenCalledWith(
        expect.stringContaining('Browser measurement timed out at warmup-base')
      );
      expect(measure).toHaveBeenCalledOnce();
      expect(close).toHaveBeenCalledOnce();
    }
  );

  it('prints the pinned Node-only rerun on a watchdog timeout', async () => {
    runNode.mockRejectedValue(Object.assign(Error('Watchdog timeout'), { code: 124 }));
    expect(await runComparison(['--no-browser'])).toBe(1);
    expect(console.log).toHaveBeenCalledWith(rerun + ' --no-browser');
    expect(prepareBrowser).not.toHaveBeenCalled();
    expect(runNode).toHaveBeenCalledOnce();
  });

  it('exits incomplete without a PC-load prompt on browser setup failure', async () => {
    prepareBrowser.mockRejectedValue(
      Object.assign(Error('Browser build failed'), { name: 'TimeoutError' })
    );
    expect(await runComparison([])).toBe(1);
    expect(console.error).toHaveBeenCalledWith(
      'Performance comparison incomplete. Browser build failed'
    );
    expect(console.log).not.toHaveBeenCalledWith(rerun);
  });
});
