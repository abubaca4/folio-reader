import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { summarizeWorkloads } from './performance/measurements.mjs';
import { runNodeWorkloads } from './performance/nodeWorkloads.mjs';
import sampleSizes from './performance/sampleSizes.json' with { type: 'json' };

if (process.env.CI || process.env.GITHUB_ACTIONS) {
  process.argv.push('performance');
  await import('./run-tests-with-timeout.mjs');
} else {
  let output;
  try {
    output = await runNodeWorkloads({ FOLIO_PERF_TIMING_ONLY: '0' });
    const report = summarizeWorkloads(output.stdout);
    console.log(
      `Median and MAD in ms over ${sampleSizes.nodeQuickRepeats} samples per workload. Counters are from the first measured sample.`
    );
    for (const [name, result] of Object.entries(report)) {
      const displayed = JSON.stringify(result, (key, value) =>
        key === 'median' || key === 'mad' ? Number(value.toFixed(3)) : value
      );
      console.log(`[performance] ${name} ${displayed}`);
    }
  } catch (error) {
    const { stdout = '', stderr = '' } = output ?? error;
    mkdirSync('test-results', { recursive: true });
    const log = path.join(mkdtempSync(path.join('test-results', 'perf-')), 'workloads.log');
    writeFileSync(log, [stdout, stderr, error.message].filter(Boolean).join('\n'));
    const reason = error.code === 124 ? 'Timed out.' : 'Workloads failed.';
    console.error(`Performance workloads incomplete. ${reason} See ${log}.`);
    process.exitCode = typeof error.code === 'number' ? error.code : 1;
  }
}
