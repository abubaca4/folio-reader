// @vitest-environment node
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const cli = fileURLToPath(new URL('../verify.mjs', import.meta.url));
const requireOnline = fileURLToPath(new URL('../require-online-audit.mjs', import.meta.url));

describe('audit connectivity requirement', () => {
  it.each([
    ['npm_config_offline', 'true', 1],
    ['NPM_CONFIG_OFFLINE', 'true', 1],
    ['npm_config_offline', 'false', 0],
  ])('handles %s=%s', (key, value, status) => {
    const env = Object.fromEntries(
      Object.entries(process.env).filter(([name]) => name.toLowerCase() !== 'npm_config_offline')
    );
    const result = spawnSync(process.execPath, [requireOnline], {
      encoding: 'utf8',
      env: { ...env, [key]: value },
    });
    expect(result.status).toBe(status);
    expect(result.stderr).toBe(
      status
        ? 'npm audit requires registry access. Disable npm offline mode to run the audit.\n'
        : ''
    );
  });
});

describe('verification audit gate', () => {
  let cwd;

  beforeEach(async () => {
    cwd = await mkdtemp(join(tmpdir(), 'folio-verify-'));
    await writeFile(join(cwd, 'checks.log'), '');
    await writeFile(
      join(cwd, 'npm.mjs'),
      `import { appendFileSync, writeFileSync } from 'node:fs';
const [, verb, script] = process.argv.slice(2);
const check = script === '--' ? verb : script;
appendFileSync('checks.log', check + '\\n');
if (check === 'audit' && process.env.FOLIO_TEST_AUDIT_ERROR) {
  console.error(process.env.FOLIO_TEST_AUDIT_ERROR);
  process.exitCode = 1;
}
if (check.startsWith('bundle')) {
  console.log('[bundle-budget] Startup entry app.js: 2 KB raw, 1 KB gzip (within limits)');
}
if (check === 'test') {
  const reportPath = process.argv.at(-1).split('=')[1];
  writeFileSync(reportPath, JSON.stringify({
    numPassedTests: 1, numFailedTests: 0, success: true, testResults: [],
  }));
}`
    );
  });

  afterEach(async () => {
    await rm(cwd, { recursive: true, force: true });
  });

  async function verify(args, auditError = '') {
    const env = Object.fromEntries(
      Object.entries(process.env).filter(([key]) => key.toLowerCase() !== 'npm_execpath')
    );
    const result = spawnSync(process.execPath, [cli, ...args], {
      cwd,
      encoding: 'utf8',
      env: {
        ...env,
        npm_execpath: join(cwd, 'npm.mjs'),
        FOLIO_TEST_AUDIT_ERROR: auditError,
      },
    });
    const calls = await readFile(join(cwd, 'checks.log'), 'utf8');
    if (!calls) throw Error(result.stdout || result.stderr || result.error?.message);
    return { status: result.status, stdout: result.stdout, commands: calls.trim().split('\n') };
  }

  it('audits only once before all other checks in a full run', async () => {
    const result = await verify([]);
    expect(result).toMatchObject({
      status: 0,
      commands: ['audit', 'lint', 'format:check', 'quality', 'typecheck', 'test', 'bundle'],
    });
    expect(result.stdout).toMatch(/^PASS audit\b/);
    expect(result.stdout).toContain('PASS build (2 KB raw, 1 KB gzip)');
  });

  it('adds the audit to a selected build', async () => {
    expect(await verify(['build'])).toMatchObject({
      status: 0,
      commands: ['audit', 'bundle'],
    });
  });

  it('audits once when selected explicitly with analysis and preserves the build label', async () => {
    const result = await verify(['build', '--analyze', 'audit']);
    expect(result).toMatchObject({ status: 0, commands: ['audit', 'bundle:analyze'] });
    expect(result.stdout).toContain('PASS build:analyze (2 KB raw, 1 KB gzip)');
  });

  it.each([
    [[], 'low severity advisory'],
    [['build', '--analyze'], 'npm error audit endpoint returned an error'],
  ])('stops after the audit for %j on %s', async (args, auditError) => {
    const result = await verify(args, auditError);
    expect(result).toMatchObject({ status: 1, commands: ['audit'] });
    expect(result.stdout).toMatch(/^FAIL audit\b/);
    expect(result.stdout).toContain(auditError);
  });

  it('leaves other selected checks independent of the registry', async () => {
    expect(await verify(['quality', 'tests'], 'registry unreachable')).toMatchObject({
      status: 0,
      commands: ['quality', 'test'],
    });
  });
});
