import { execFileSync, spawn } from 'node:child_process';

const rawTimeout = Number.parseInt(process.env.TEST_TIMEOUT_MS ?? '', 10);
const timeoutMs = Number.isFinite(rawTimeout) && rawTimeout > 0 ? rawTimeout : 45000;
const args = process.argv.slice(2);
const isWin = process.platform === 'win32';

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

const child = isWin
  ? spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/c', 'npx', 'vitest', 'run', ...args], {
      stdio: 'inherit',
    })
  : spawn('npx', ['vitest', 'run', ...args], {
      stdio: 'inherit',
      detached: true,
    });

let timedOut = false;

const timer = setTimeout(() => {
  timedOut = true;
  killProcessTree(child.pid);
  const secs = Math.round(timeoutMs / 1000);
  process.stderr.write(
    `\nERROR: Test suite exceeded hard timeout (${secs}s) — possible synchronous infinite loop. Process tree terminated.\n`
  );
  process.exit(124);
}, timeoutMs);

child.on('error', (err) => {
  clearTimeout(timer);
  process.stderr.write(`ERROR: Failed to launch Vitest: ${err.message}\n`);
  process.exit(1);
});

child.on('exit', (code, signal) => {
  clearTimeout(timer);
  if (timedOut) return;
  process.exit(code ?? (signal ? 1 : 0));
});

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    clearTimeout(timer);
    killProcessTree(child.pid);
    process.exit(130);
  });
}
