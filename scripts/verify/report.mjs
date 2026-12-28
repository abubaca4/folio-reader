import { closeSync, openSync } from 'node:fs';
import path from 'node:path';
import { stripVTControlCharacters } from 'node:util';

export function testReportArguments(reportPath) {
  return ['--reporter=default', '--reporter=json', '--outputFile.json=' + reportPath];
}

export function withLogFiles(stdoutPath, stderrPath, run) {
  const stdout = openSync(stdoutPath, 'w');
  try {
    const stderr = openSync(stderrPath, 'w');
    try {
      return run(stdout, stderr);
    } finally {
      closeSync(stderr);
    }
  } finally {
    closeSync(stdout);
  }
}

function lines(output) {
  return stripVTControlCharacters(output)
    .split(/\r?\n/)
    .filter((line) => line.trim());
}

function npmOutput(output) {
  const content = lines(output);
  if (content[0]?.startsWith('> folio-reader@')) return content.slice(2);
  return content;
}

function testFailures(files) {
  const details = [];
  for (const file of files) {
    const relative = path.relative(process.cwd(), file.name).replaceAll('\\', '/');
    if (file.message) details.push(relative + ': ' + file.message);
    for (const test of file.assertionResults) {
      if (test.status !== 'failed') continue;
      details.push(relative + ' > ' + test.fullName);
      for (const message of test.failureMessages) {
        const [reason] = message.split(/\r?\n\s+at /, 1);
        details.push(
          ...lines(reason)
            .slice(0, 8)
            .map((line) => '  ' + line)
        );
      }
    }
  }
  return details;
}

function testSummary(result, logs, allowEmpty) {
  if (result.status === 124) {
    const timeout = lines(logs.stderr()).find((line) =>
      line.startsWith('ERROR: Test suite exceeded')
    );
    return { details: [timeout ?? 'Test watchdog exceeded its hard timeout (exit 124).'] };
  }
  const details = [];
  let note;
  let counts;
  try {
    const { numPassedTests: passed, numFailedTests: failed, success, testResults } = logs.report();
    if (
      typeof success !== 'boolean' ||
      ![passed, failed].every((n) => Number.isSafeInteger(n) && n >= 0)
    )
      throw Error('Invalid Vitest report.');
    details.push(...testFailures(testResults));
    counts = { passed, failed };
    note = `${passed} passed, ${failed} failed`;
    if (passed + failed === 0 && !allowEmpty) details.push('Vitest ran zero tests.');
    else if (!details.length && (!success || failed)) details.push('Vitest reported a failure.');
  } catch {
    details.push('Vitest did not write a valid test report.');
  }
  if (result.status !== 0) {
    const errors = lines(logs.stderr());
    const unhandled = errors.findIndex((line) =>
      /^\s*(?:⎯+\s*)?(?:Unhandled (?:Errors?|Rejection)|Uncaught Exception)\b/i.test(line)
    );
    if (unhandled !== -1) {
      details.push(...errors.slice(unhandled, unhandled + 16));
    } else if (note === undefined) {
      const terminal = errors.findLastIndex((line) =>
        /^\s*(?:⎯+\s*)?(?:Startup Error\b|[A-Za-z]*Error:|No test files found\b)/i.test(line)
      );
      details.push(
        ...(terminal === -1 ? errors.slice(-16) : errors.slice(terminal, terminal + 16))
      );
    }
  }
  return { details, note, counts };
}

function buildSummary(result, logs) {
  const output = npmOutput(logs.stdout());
  const warnings = output.filter((line) =>
    /^\s*(?:\[[^\]]+\]\s*)*(?:WARN(?:ING)?\b|\(!\)|⚠)|^\[bundle-budget\].*skipping report/i.test(
      line
    )
  );
  const details = [...new Set([...lines(logs.stderr()), ...warnings])];
  const entries = output.flatMap((line) => {
    const entry = line.match(/^\[bundle-budget\] Startup entry .+?: (.+? raw, .+? gzip) \(within /);
    return entry ? [entry[1]] : [];
  });
  if (result.status === 0 && !details.length && !entries.length) {
    details.push('Build did not report a startup bundle budget result.');
  }
  return { details: details.slice(0, 24), note: entries.join('; ') };
}

function commandFailure(name, logs) {
  const output = [...lines(logs.stderr()), ...npmOutput(logs.stdout())];
  if (name === 'quality') {
    return output.filter(
      (line) => !/^(?:Quality \{|Non-test functions |Use npm run quality:report )/.test(line)
    );
  }
  if (name === 'audit') {
    return output.filter(
      (line) => !/^(?:undefined$|npm error (?:Log files|You can rerun|A complete log))/.test(line)
    );
  }
  return output.slice(0, 24);
}

export function summarize(name, result, logs, { allowEmptyTests = false } = {}) {
  if (result.error) return { details: [`Could not start check: ${result.error.message}`] };
  if (result.signal) return { details: [`Check terminated by ${result.signal}.`] };
  const summary =
    name === 'tests'
      ? testSummary(result, logs, allowEmptyTests)
      : name === 'build'
        ? buildSummary(result, logs)
        : { details: [] };
  if (result.status !== 0 && !summary.details.length) {
    summary.details.push(...commandFailure(name, logs));
    if (!summary.details.length)
      summary.details.push(`Check failed with exit code ${result.status}.`);
  }
  return summary;
}
