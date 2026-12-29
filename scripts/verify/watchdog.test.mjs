// @vitest-environment node
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, expect, it } from 'vitest';

const script = fileURLToPath(new URL('../run-tests-with-timeout.mjs', import.meta.url));
let cwd;

beforeEach(() => {
  mkdirSync('test-results', { recursive: true });
  cwd = mkdtempSync(path.resolve('test-results', 'watchdog fixture-'));
  writeFileSync(
    path.join(cwd, 'example.test.mjs'),
    `import { expect, test } from 'vitest';
test('passes with output', () => {
  console.log('fixture stdout');
  console.error('fixture stderr');
  expect(true).toBe(true);
});
test('fails with assertion', () => expect(true).toBe(false));`
  );
});

afterEach(() => {
  rmSync(cwd, { recursive: true });
});

function run(pattern, ...args) {
  return spawnSync(process.execPath, [script, '--compact', '--testNamePattern', pattern, ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, FORCE_COLOR: '0' },
  });
}

function resultDirectory() {
  const results = path.join(cwd, 'test-results');
  const [folder] = readdirSync(results);
  return path.join(results, folder);
}

it('prints only a pass count and saves the original Vitest output', () => {
  const { status, stdout, stderr } = run('passes with output');
  expect({ status, stdout: stdout.trim(), stderr }).toEqual({
    status: 0,
    stdout: 'PASS tests (1 passed)',
    stderr: '',
  });
  const folder = resultDirectory();
  expect(readFileSync(path.join(folder, 'tests.log'), 'utf8')).toContain('fixture stdout');
  expect(readFileSync(path.join(folder, 'tests.stderr.log'), 'utf8')).toContain('fixture stderr');
  const report = JSON.parse(readFileSync(path.join(folder, 'tests.json'), 'utf8'));
  expect(report).toMatchObject({ numPassedTests: 1, numFailedTests: 0 });
});

it('prints the failed assertion and a path to the full logs', () => {
  const { status, stdout, stderr } = run('fails with assertion');
  expect(status).toBe(1);
  expect(stdout).toBe('');
  expect(stderr).toContain('FAIL tests (0 passed, 1 failed)');
  expect(stderr).toContain('example.test.mjs > fails with assertion');
  expect(stderr).toContain('AssertionError: expected true to be false');
  expect(stderr).toContain(
    'Logs: ' + path.relative(cwd, path.join(resultDirectory(), 'tests*.log'))
  );
});

it('preserves a successful empty run without reporting a pass', () => {
  const { status, stdout, stderr } = run('name does not match');
  expect({ status, stdout: stdout.trim(), stderr }).toEqual({
    status: 0,
    stdout: 'NO TESTS ran',
    stderr: '',
  });
});

it('honors an explicit watchdog timeout', () => {
  const { status, stderr } = spawnSync(process.execPath, [script, '--compact'], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, FORCE_COLOR: '0', TEST_TIMEOUT_MS: '1' },
  });
  expect(status).toBe(124);
  expect(stderr).toContain('ERROR: Test suite exceeded hard timeout');
});

it('preserves explicit reporter selection and output files', () => {
  const { status, stdout, stderr } = run(
    'passes with output',
    '--reporter',
    'verbose',
    '--reporter=json',
    '--outputFile.json=report with spaces.json'
  );
  expect(status).toBe(0);
  expect(stdout).toContain('report with spaces.json');
  expect(stdout).not.toContain('PASS tests');
  expect(stderr).toContain('fixture stderr');
  const report = JSON.parse(readFileSync(path.join(cwd, 'report with spaces.json'), 'utf8'));
  expect(report).toMatchObject({ numPassedTests: 1, numFailedTests: 0 });
});
