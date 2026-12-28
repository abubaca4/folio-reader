// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { summarize } from './report.mjs';

function logs({ stdout = '', stderr = '', report } = {}) {
  return {
    stdout: () => stdout,
    stderr: () => stderr,
    report: () => report,
  };
}

describe('verification diagnostics', () => {
  it('keeps new debt and baseline changes without printing counts for known findings', () => {
    const stdout = [
      'NEW Q201 src/reader.ts:12 turnPage',
      '  Value 16, limit 15. Simplify the function.',
      'BASELINE stale Q201|src/reader.ts|position',
      '  Run npm run quality:prune and commit the reduced baseline.',
      'Quality { new: 1, worse: 0, known: 36, review: 22, baselineErrors: 1 }',
      'Non-test functions 6595 mean complexity 2.45 peak 29',
      'Use npm run quality:report for all findings, including review suggestions.',
    ];
    const summary = summarize('quality', { status: 1 }, logs({ stdout: stdout.join('\n') }));
    expect(summary.details).toEqual(stdout.slice(0, 4));
  });

  it('keeps quality tool failures', () => {
    const stderr = 'Quality check could not complete. Missing quality base.';
    expect(summarize('quality', { status: 2 }, logs({ stderr })).details).toEqual([stderr]);
  });

  it('keeps the audit endpoint error without npm log-directory noise', () => {
    const stderr = [
      'npm warn audit request failed, reason: getaddrinfo ENOTFOUND registry.npmjs.org',
      'npm error audit endpoint returned an error',
      'npm error Log files were not written',
    ];
    const summary = summarize(
      'audit',
      { status: 1 },
      logs({ stdout: 'undefined', stderr: stderr.join('\n') })
    );
    expect(summary.details).toEqual(stderr.slice(0, 2));
  });

  it('reports failed test names, assertion messages and counts', () => {
    const report = {
      numPassedTests: 8,
      numFailedTests: 1,
      success: false,
      testResults: [
        {
          name: 'src/reader.test.ts',
          assertionResults: [
            {
              fullName: 'reader opens a book',
              status: 'failed',
              failureMessages: ['AssertionError: expected 0 to equal 1\n    at reader.test.ts:12'],
            },
          ],
        },
      ],
    };
    const summary = summarize('tests', { status: 1 }, logs({ report }));
    expect(summary).toEqual({
      note: '8 passed, 1 failed',
      counts: { passed: 8, failed: 1 },
      details: [
        'src/reader.test.ts > reader opens a book',
        '  AssertionError: expected 0 to equal 1',
      ],
    });
  });

  it('fails an empty test run even when Vitest exits successfully', () => {
    const report = { numPassedTests: 0, numFailedTests: 0, success: true, testResults: [] };
    const summary = summarize('tests', { status: 0 }, logs({ report }));
    expect(summary).toMatchObject({
      note: '0 passed, 0 failed',
      details: ['Vitest ran zero tests.'],
    });
  });

  it('fails a missing report and preserves the watchdog timeout', () => {
    const stderr =
      'ERROR: Test suite exceeded hard timeout (45s) — possible synchronous infinite loop.';
    const summary = summarize('tests', { status: 124 }, logs({ stderr }));
    expect(summary.details).toEqual([stderr]);
    expect(summarize('tests', { status: 0 }, logs()).details).toHaveLength(1);
  });

  it.each(['Unhandled Errors', 'Unhandled Rejection', 'Uncaught Exception'])(
    'starts the stderr excerpt at the %s banner after noisy output',
    (title) => {
      const report = { numPassedTests: 8, numFailedTests: 0, success: true, testResults: [] };
      const banner = `⎯⎯ ${title} ⎯⎯`;
      const error = 'Error: pending reader operation rejected';
      const stderr = ['irrelevant warning\n'.repeat(20), banner, error].join('\n');
      const summary = summarize('tests', { status: 1 }, logs({ report, stderr }));
      expect(summary).toMatchObject({ note: '8 passed, 0 failed', details: [banner, error] });
    }
  );

  it('keeps a terminal Vitest error when a missing report follows noisy stderr', () => {
    const error = 'ERROR: Failed to launch Vitest: ENOENT';
    const stderr = [
      'irrelevant warning\n'.repeat(20),
      error,
      '    at spawnVitest\n'.repeat(20),
    ].join('\n');
    const summary = summarize('tests', { status: 1 }, logs({ stderr }));
    expect(summary.details.slice(0, 2)).toEqual([
      'Vitest did not write a valid test report.',
      error,
    ]);
    expect(summary.details).toHaveLength(17);
  });

  it('fails build warnings and a missing budget even when the command exits successfully', () => {
    const stdout =
      'dist/assets/index-fixture.js 286.34 kB\n[bundle-budget] Startup entry index-fixture.js: 286.34 kB raw, 82.20 kB gzip (within 300 kB / 100 kB budget).';
    const status = { status: 0 };
    expect(summarize('build', status, logs({ stdout }))).toEqual({
      details: [],
      note: '286.34 kB raw, 82.20 kB gzip',
    });
    const stderr = '[bundle-budget] WARNING: Startup chunk exceeds startup budget.';
    expect(summarize('build', status, logs({ stdout, stderr })).details).toEqual([stderr]);
    const warning = '[PLUGIN_TIMINGS] Warning: Slow plugin';
    expect(summarize('build', status, logs({ stdout: stdout + '\n' + warning })).details).toEqual([
      warning,
    ]);
    expect(summarize('build', status, logs()).details).toEqual([
      'Build did not report a startup bundle budget result.',
    ]);
  });
});
