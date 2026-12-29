// @vitest-environment node
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { collectPairs, summarizePairs } from '../performance/measurements.mjs';
import { prepareSources, selectSources } from '../performance/snapshots.mjs';
import { summarizeTimings } from '../performance/statistics.mjs';

let repo;

afterEach(() => {
  if (repo) rmSync(repo, { recursive: true, force: true });
  repo = undefined;
  vi.unstubAllEnvs();
});

function git(...args) {
  return execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
}

function write(file, data) {
  writeFileSync(path.join(repo, file), data);
}

function commit(message) {
  git('add', '.');
  git('-c', 'commit.gpgsign=false', 'commit', '-qm', message);
  return git('rev-parse', 'HEAD');
}

function fixture() {
  const results = path.resolve('test-results');
  mkdirSync(results, { recursive: true });
  repo = mkdtempSync(path.join(results, 'paired-test-'));
  for (const key of Object.keys(process.env).filter((key) => /^GIT_/i.test(key))) {
    vi.stubEnv(key, undefined);
  }
  vi.stubEnv('GIT_CONFIG_GLOBAL', path.join(repo, 'scratch/empty.gitconfig'));
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
  git('init', '-q', '--template=');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'core.autocrlf', 'false');
  mkdirSync(path.join(repo, 'src'));
  mkdirSync(path.join(repo, 'public'));
  write('.gitignore', 'scratch/\nsrc/ignored.js\n');
  write('index.html', '<html></html>');
  write('public/icon.svg', '<svg/>');
  write('vite.config.ts', 'configuration');
  write('src/app.js', 'initial');
  write('src/remove.js', 'old');
  const parent = commit('initial');
  write('src/app.js', 'head');
  const head = commit('update');
  return { parent, head };
}

describe('adjacent samples', () => {
  it('warms each side and runs five sequential base/candidate pairs', async () => {
    let active = false;
    const measure = vi.fn(async (side, label) => {
      expect(active).toBe(false);
      active = true;
      await Promise.resolve();
      active = false;
      return { readCpuMs: label === 'warmup' && side === 'candidate' ? 1000 : 10 };
    });
    const result = await collectPairs(measure);
    expect(measure.mock.calls).toEqual(
      ['warmup', 'pair-1', 'pair-2', 'pair-3', 'pair-4', 'pair-5'].flatMap((label) => [
        ['base', label],
        ['candidate', label],
      ])
    );
    expect(result.pairs).toHaveLength(5);
    expect(result.warmup.candidate.readCpuMs).toBe(1000);
    expect(result.metrics.readCpuMs).toMatchObject({
      candidateMs: 10,
      deltaMadMs: 0,
      slowdown: false,
    });
  });

  it('keeps CPU statistics for a consistent increase without raising an advisory', () => {
    const result = summarizePairs(
      [100, 101, 102, 103, 104].map((cpuMs, index) => ({
        base: { 'paginated.open.cpuMs': cpuMs },
        candidate: { 'paginated.open.cpuMs': [0, 151, 162, 183, 300][index] },
      }))
    );
    expect(result['paginated.open.cpuMs']).toEqual({
      baseMs: 102,
      baseMadMs: 1,
      candidateMs: 162,
      candidateMadMs: 21,
      deltaMs: 60,
      deltaMadMs: 20,
      positivePairs: 4,
      slowdown: false,
    });
  });

  it.each([
    ['both thresholds with four increases', 100, [130, 130, 130, 130, 0], true],
    ['the absolute threshold', 10, [14, 14, 14, 14, 14], false],
    ['the relative threshold', 100, [129, 129, 129, 129, 129], false],
    ['the number of increases', 100, [140, 140, 140, 100, 90], false],
  ])('checks elapsed time against %s', (_, baseline, candidates, slowdown) => {
    const result = summarizePairs(
      candidates.map((wallMs) => ({ base: { wallMs: baseline }, candidate: { wallMs } }))
    );
    expect(result.wallMs.slowdown).toBe(slowdown);
  });

  it('reports the dispersion of paired differences with a negative delta and an outlier', () => {
    const result = summarizePairs(
      [10, 11, 12, 13, 14].map((wallMs, index) => ({
        base: { wallMs },
        candidate: { wallMs: [5, 12, 15, 20, 200][index] },
      }))
    );
    expect(result.wallMs).toMatchObject({
      baseMs: 12,
      baseMadMs: 1,
      candidateMs: 15,
      candidateMadMs: 5,
      deltaMs: 3,
      deltaMadMs: 4,
      slowdown: false,
    });
  });

  it('rejects invalid warmup results before starting the measured pairs', async () => {
    const measure = vi
      .fn()
      .mockResolvedValueOnce({ wallMs: 10 })
      .mockResolvedValueOnce({ cpuMs: 10 });
    await expect(collectPairs(measure)).rejects.toThrow('Unexpected metrics at warmup-candidate');
    expect(measure).toHaveBeenCalledTimes(2);
  });

  it('rejects missing samples and stops on a failed measurement without retrying', async () => {
    const sample = { readCpuMs: 10 };
    const pair = { base: sample, candidate: sample };
    expect(() => summarizePairs([pair])).toThrow(/Expected 5 timing pairs/);
    expect(() => summarizePairs([pair, pair, pair, pair, { base: sample, candidate: {} }])).toThrow(
      /missing timing/
    );
    const measure = vi
      .fn()
      .mockResolvedValueOnce({ readCpuMs: 1 })
      .mockRejectedValue(Error('failed'));
    await expect(collectPairs(measure)).rejects.toThrow('failed');
    expect(measure).toHaveBeenCalledTimes(2);
  });
});

it('computes the median and median absolute deviation for odd and even sample counts', () => {
  expect(summarizeTimings([300, 10, 8, 4, 6])).toEqual({ median: 8, mad: 2 });
  expect(summarizeTimings([100, 4, 8, 6])).toEqual({ median: 7, mad: 2 });
  expect(() => summarizeTimings([])).toThrow('Invalid timing samples');
  expect(() => summarizeTimings([Number.NaN])).toThrow('Invalid timing samples');
});

describe('source snapshots', () => {
  it('uses parent vs HEAD for tooling edits and allows an explicit base', () => {
    const { parent, head } = fixture();
    write('vite.config.ts', 'local settings');
    write('src/ignored.js', 'ignored');
    mkdirSync(path.join(repo, 'src/utils'));
    write('src/utils/testTiming.ts', 'measurement');
    write('src/app.test.ts', 'fixture');
    expect(selectSources(repo)).toEqual({ base: parent, head, workingTree: false });
    expect(selectSources(repo, 'HEAD')).toEqual({ base: head, head, workingTree: false });
    const scratch = path.join(repo, 'scratch');
    mkdirSync(scratch);
    const snapshots = prepareSources(repo, scratch, selectSources(repo));
    expect(readFileSync(path.join(snapshots.base, 'src/app.js'), 'utf8')).toBe('initial');
    expect(readFileSync(path.join(snapshots.candidate, 'src/app.js'), 'utf8')).toBe('head');
    expect(existsSync(path.join(snapshots.candidate, 'vite.config.ts'))).toBe(false);
  });

  it('includes added, modified and deleted application files without changing Git', () => {
    const { head } = fixture();
    write('src/app.js', 'edited');
    write('src/added.js', 'new');
    write('src/ignored.js', 'ignored');
    rmSync(path.join(repo, 'src/remove.js'));
    const status = git('status', '--short');
    const sources = selectSources(repo);
    expect(sources).toEqual({ base: head, head, workingTree: true });
    const scratch = path.join(repo, 'scratch');
    mkdirSync(scratch);
    const { base, candidate } = prepareSources(repo, scratch, sources);
    expect(readFileSync(path.join(base, 'src/app.js'), 'utf8')).toBe('head');
    expect(readFileSync(path.join(candidate, 'src/app.js'), 'utf8')).toBe('edited');
    expect(readFileSync(path.join(candidate, 'src/added.js'), 'utf8')).toBe('new');
    expect(existsSync(path.join(candidate, 'src/remove.js'))).toBe(false);
    expect(existsSync(path.join(candidate, 'src/ignored.js'))).toBe(false);
    expect(git('status', '--short')).toBe(status);
  });

  it('snapshots vendored assets when introduced in the working tree or a commit', () => {
    const { head } = fixture();
    const asset = 'vendor/metafile-rs/metafile_wasm_bg.wasm';
    mkdirSync(path.join(repo, 'vendor/metafile-rs'), { recursive: true });
    write(asset, 'fixture');
    const localScratch = path.join(repo, 'local');
    const commitScratch = path.join(repo, 'committed');
    mkdirSync(localScratch);
    mkdirSync(commitScratch);
    const working = selectSources(repo);
    expect(working).toEqual({ base: head, head, workingTree: true });
    const local = prepareSources(repo, localScratch, working);
    expect(existsSync(path.join(local.base, asset))).toBe(false);
    expect(readFileSync(path.join(local.candidate, asset), 'utf8')).toBe('fixture');

    git('add', asset);
    git('commit', '-m', 'Vendor engine');
    const committed = prepareSources(repo, commitScratch, selectSources(repo));
    expect(existsSync(path.join(committed.base, asset))).toBe(false);
    expect(readFileSync(path.join(committed.candidate, asset), 'utf8')).toBe('fixture');
  });
});

it.each(['CI', 'GITHUB_ACTIONS'])(
  'skips %s before parsing arguments or preparing sources',
  (flag) => {
    const output = execFileSync(process.execPath, ['scripts/perf-compare.mjs', '--invalid'], {
      encoding: 'utf8',
      env: { ...process.env, CI: '', GITHUB_ACTIONS: '', [flag]: 'true' },
    });
    expect(output).toMatch(/Skipped local performance comparison in CI/);
  }
);
