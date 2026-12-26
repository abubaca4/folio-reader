process.env.FOLIO_PERF_REPORT = '1';
process.argv.push('performance', '--reporter=verbose', '--disableConsoleIntercept');
await import('./run-tests-with-timeout.mjs');
