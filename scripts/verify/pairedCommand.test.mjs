// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runComparison } from '../perf-compare.mjs';
import { prepareBrowser } from '../performance/browser.mjs';
import { parseTimings } from '../performance/measurements.mjs';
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

function nodeOutput(ms) {
  const timing = { cpuMs: ms, wallMs: ms };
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
        const sample = sync
          ? {
              timings,
              idleChecks: sampleSizes.nodeSyncIdleChecks,
              chapterUpdates: sampleSizes.nodeSyncChapterUpdates,
            }
          : { timings };
        return Array(sync ? 1 : sampleSizes.nodeReaderRepeats).fill(
          `[performance] ${name} ${JSON.stringify(sample)}`
        );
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
  runNode.mockResolvedValue(nodeOutput(20));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe('Node timing output', () => {
  it('sums every reader repeat and keeps the total from each sync batch', () => {
    const { stdout } = nodeOutput(20);
    const metrics = parseTimings(stdout.replace('"cpuMs":20', '"cpuMs":0'));
    expect(metrics).toMatchObject({
      'paginated.open.cpuMs': 20 * (sampleSizes.nodeReaderRepeats - 1),
      'paginated.open.wallMs': 20 * sampleSizes.nodeReaderRepeats,
      'sync.idle.cpuMs': 20,
      'sync.burst.wallMs': 20,
    });
  });

  it('rejects missing and extra reader samples, incomplete sync work and missing timing fields', () => {
    const { stdout } = nodeOutput(20);
    const [first, ...remaining] = stdout.split('\n');
    expect(() => parseTimings(remaining.join('\n'))).toThrow(/paginated samples/);
    expect(() => parseTimings(`${stdout}\n${first}`)).toThrow(/paginated samples/);
    expect(() => parseTimings(stdout.replace(/"idleChecks":\d+/, '"idleChecks":1'))).toThrow(
      /Incomplete sync timing batch/
    );
    expect(() => parseTimings(stdout.replace('"cpuMs":20', '"cpuMs":null'))).toThrow(
      /paginated.open/
    );
  });
});

describe('paired comparison command', () => {
  it('prints the paired increase and pinned rerun while exiting successfully on slowdown', async () => {
    const measure = vi.fn(async (side) => ({ turnWallMs: side === 'base' ? 10 : 20 }));
    const close = vi.fn();
    prepareBrowser.mockResolvedValue({ measure, close });
    expect(await runComparison([])).toBe(0);
    expect(console.log).toHaveBeenCalledWith(
      'Slowdown advisory for turnWallMs. Paired median increased by 10.0 ms.'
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
