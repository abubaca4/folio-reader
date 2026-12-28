import { execFileSync, spawn } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { summarize, testReportArguments, withLogFiles } from './verify/report.mjs';

const rawTimeout = Number.parseInt(process.env.TEST_TIMEOUT_MS ?? '', 10);
const timeoutMs = Number.isFinite(rawTimeout) && rawTimeout > 0 ? rawTimeout : 45000;
const compact = process.argv[2] === '--compact';
const args = process.argv.slice(compact ? 3 : 2);
const isWin = process.platform === 'win32';
const vitest = fileURLToPath(new URL('vitest.mjs', import.meta.resolve('vitest/package.json')));

function launch(args, stdio) {
  return spawn(process.execPath, [vitest, 'run', ...args], { stdio, detached: !isWin });
}

function start() {
  const ownOutput =
    /^(?:-[hvw]|--(?:reporter|output-?file|help|version|watch|ui|standalone|merge-?reports|list-?tags|clear-?cache))(?:[.=]|$)/i;
  if (!compact || args.some((arg) => ownOutput.test(arg))) {
    return { child: launch(args, 'inherit') };
  }

  mkdirSync('test-results', { recursive: true });
  const folder = mkdtempSync(path.join('test-results', 'tests-'));
  const stdoutPath = path.join(folder, 'tests.log');
  const stderrPath = path.join(folder, 'tests.stderr.log');
  const reportPath = path.resolve(folder, 'tests.json');
  const child = withLogFiles(stdoutPath, stderrPath, (stdout, stderr) =>
    launch([...testReportArguments(reportPath), ...args], ['inherit', stdout, stderr])
  );
  return { child, stdoutPath, stderrPath, reportPath };
}

const { child, stdoutPath, stderrPath, reportPath } = start();

function finish(status, message) {
  process.exitCode = status;
  if (message) {
    if (stderrPath) appendFileSync(stderrPath, message + '\n');
    else console.error(message);
  }
  if (!reportPath) return;

  const { details, note, counts } = summarize(
    'tests',
    { status },
    {
      stdout: () => readFileSync(stdoutPath, 'utf8'),
      stderr: () => readFileSync(stderrPath, 'utf8'),
      report: () => JSON.parse(readFileSync(reportPath, 'utf8')),
    },
    { allowEmptyTests: status === 0 }
  );
  if (!details.length) {
    console.log(counts.passed ? `PASS tests (${counts.passed} passed)` : 'NO TESTS ran');
    return;
  }
  process.exitCode = status || 1;
  console.error(
    [
      `FAIL tests${note ? ' (' + note + ')' : ''}`,
      ...details.map((line) => '  ' + line),
      `  Logs: ${stdoutPath.replace(/\.log$/, '*.log')}`,
    ].join('\n')
  );
}

function killProcessTree(pid) {
  if (!pid) return;
  if (isWin) {
    try {
      execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' });
    } catch {
      // Ignore if process already exited.
    }
  } else {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // Ignore if process already exited.
      }
    }
  }
}

let timedOut = false;

const timer = setTimeout(() => {
  timedOut = true;
  killProcessTree(child.pid);
  const secs = Math.round(timeoutMs / 1000);
  child.unref();
  finish(
    124,
    `ERROR: Test suite exceeded hard timeout (${secs}s) — possible synchronous infinite loop. Process tree terminated.`
  );
}, timeoutMs);

child.on('error', (err) => {
  clearTimeout(timer);
  finish(1, `ERROR: Failed to launch Vitest: ${err.message}`);
});

child.on('exit', (code, signal) => {
  clearTimeout(timer);
  if (timedOut) return;
  finish(code ?? (signal ? 1 : 0));
});

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    clearTimeout(timer);
    killProcessTree(child.pid);
    process.exit(130);
  });
}
