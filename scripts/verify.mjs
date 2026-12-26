import { spawnSync } from 'node:child_process';
import { closeSync, mkdirSync, mkdtempSync, openSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { summarize } from './verify/report.mjs';

const checks = {
  lint: ['run', 'lint'],
  format: ['run', 'format:check'],
  quality: ['run', 'quality'],
  typecheck: ['run', 'typecheck'],
  tests: ['test'],
  build: ['run', 'build'],
  audit: ['run', 'audit'],
};

function select(args) {
  const analyze = args.includes('--analyze');
  const requested = args.filter((arg) => arg !== '--analyze');
  const unknown = requested.find((name) => !Object.hasOwn(checks, name));
  if (unknown !== undefined) throw Error(`Unknown verification check "${unknown}".`);
  const names = Object.keys(checks).filter((name) => !requested.length || requested.includes(name));
  if (analyze && !names.includes('build')) throw Error('--analyze requires the build check.');
  return names.map((name) => [
    name,
    analyze && name === 'build' ? ['run', 'build:analyze'] : checks[name],
  ]);
}

function capture(command, stdoutPath, stderrPath) {
  const stdout = openSync(stdoutPath, 'w');
  try {
    const stderr = openSync(stderrPath, 'w');
    try {
      return spawnSync(
        process.execPath,
        [process.env.npm_execpath, '--loglevel=warn', ...command],
        {
          stdio: ['ignore', stdout, stderr],
          env: { ...process.env, FORCE_COLOR: '0' },
        }
      );
    } finally {
      closeSync(stderr);
    }
  } finally {
    closeSync(stdout);
  }
}

function run(name, command, folder) {
  const stdoutPath = path.join(folder, name + '.log');
  const stderrPath = path.join(folder, name + '.stderr.log');
  const reportPath = path.join(folder, 'tests.json');
  const args =
    name === 'tests'
      ? [
          ...command,
          '--',
          '--reporter=default',
          '--reporter=json',
          '--outputFile.json=' + reportPath,
        ]
      : command;
  const result = capture(args, stdoutPath, stderrPath);
  if (result.signal === 'SIGINT' || result.status === 130) process.exit(130);
  const { details, note } = summarize(name, result, {
    stdout: () => readFileSync(stdoutPath, 'utf8'),
    stderr: () => readFileSync(stderrPath, 'utf8'),
    report: () => JSON.parse(readFileSync(reportPath, 'utf8')),
  });
  const failed = details.length > 0;
  const label = command[1] === 'build:analyze' ? 'build:analyze' : name;
  console.log(`${failed ? 'FAIL' : 'PASS'} ${label}${note ? ' (' + note + ')' : ''}`);
  if (failed) {
    for (const detail of details) console.log('  ' + detail);
    console.log(`  Logs: ${path.join(folder, name)}*.log`);
    process.exitCode = 1;
  }
}

try {
  const selected = select(process.argv.slice(2));
  if (!process.env.npm_execpath) throw Error('Run verification through npm run verify.');
  mkdirSync('test-results', { recursive: true });
  const folder = mkdtempSync(path.join('test-results', 'verify-'));
  for (const [name, command] of selected) run(name, command, folder);
} catch (error) {
  console.error(error.message);
  console.error(
    'Usage: npm run verify -- [lint format quality typecheck tests build audit] [--analyze]'
  );
  process.exitCode = 1;
}
