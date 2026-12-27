import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);
const cwd = fileURLToPath(new URL('../../', import.meta.url));

export function runNodeWorkloads(settings) {
  return run(
    process.execPath,
    [
      'scripts/run-tests-with-timeout.mjs',
      'src/reader/performance/reading.test.ts',
      'src/sync/performance/sync.test.ts',
      '--disableConsoleIntercept',
      '--maxWorkers=1',
      '--pool=forks',
    ],
    {
      cwd,
      env: {
        ...process.env,
        FORCE_COLOR: '0',
        FOLIO_PERF_REPORT: '1',
        ...settings,
      },
    }
  );
}
