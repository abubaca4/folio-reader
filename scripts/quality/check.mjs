import { checkParserVersions } from './parserVersions.mjs';
import { limits, sourceFiles } from './config.mjs';
import { parse } from './syntax.mjs';
import { structure } from './structure.mjs';
import { metrics } from './metrics.mjs';
import { duplicates } from './duplicates.mjs';
import { dependencies } from './dependencies.mjs';
import { assess, identify, isRegression } from './baseline.mjs';

const groups = { structure: 'Q1', complexity: 'Q2', duplicates: 'Q3', dependencies: 'Q4' };
const args = process.argv.slice(2);
const json = args.includes('--json');
const strict = args.includes('--strict');
const full = args.includes('--report') || strict;
const prune = args.includes('--prune');
const group = args.find((x) => Object.hasOwn(groups, x));
const matches = (item) => item.id.startsWith(groups[group] ?? '');

async function scan() {
  const files = sourceFiles();
  const index = new Map(
    files.filter((file) => !file.endsWith('.css')).map((file) => [file, parse(file)])
  );
  const { issues, stats } = metrics(index);
  const items = identify([
    ...issues,
    ...structure(files),
    ...duplicates(index),
    ...(await dependencies()),
  ]);
  return { items, stats: { ...stats, files: files.length } };
}

function printFinding(item) {
  const { rule, status, file, line, subject, value, limit, related, action, allowance } = item;
  const locations = [{ file, line }, ...(related ?? [])]
    .map((x) => x.file + ':' + x.line)
    .join(' <-> ');
  console.log([status.toUpperCase(), rule, locations, subject].join(' '));
  console.log(
    '  Value ' +
      value +
      ', limit ' +
      limit +
      (allowance ? ', baseline ' + allowance : '') +
      '. ' +
      action
  );
  if (item.cycle) console.log('  ' + [file, ...item.cycle].join(' -> '));
}

function display(report) {
  const { findings, changes, stats, summary, counts } = report;
  if (json) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }
  for (const item of findings) if (full || isRegression(item)) printFinding(item);
  for (const change of changes) {
    console.log('BASELINE ' + change.reason + ' ' + change.id);
    console.log(
      change.reason === 'raised'
        ? '  Restore the Git allowance and fix the regression.'
        : '  Run npm run quality:prune and commit the reduced baseline.'
    );
  }
  console.log('Quality', summary);
  if (full) console.log('Findings by rule', counts);
  console.log(
    'Non-test functions',
    stats.functions,
    'mean complexity',
    stats.mean.toFixed(2),
    'peak',
    stats.peak
  );
  if (!full)
    console.log('Use npm run quality:report for all findings, including review suggestions.');
}

function options() {
  const allowed = ['--json', '--report', '--strict', '--prune', ...Object.keys(groups)];
  if (
    args.some((arg) => !allowed.includes(arg)) ||
    args.filter((arg) => Object.hasOwn(groups, arg)).length > 1
  )
    throw Error('Choose one quality group and optional --json, --report or --strict.');
  if (prune && (group || full)) throw Error('Pruning requires the complete quality check.');
}

async function main() {
  options();
  checkParserVersions();
  const { items, stats } = await scan();
  const result = assess(items, prune);
  const findings = result.findings.filter(matches);
  const changes = result.changes.filter(matches);
  const summary = { new: 0, worse: 0, known: 0, review: 0, baselineErrors: changes.length };
  const counts = {};
  for (const item of findings) {
    summary[item.status]++;
    counts[item.rule] = (counts[item.rule] ?? 0) + 1;
  }
  const failed = summary.new + summary.worse + changes.length + (strict ? summary.known : 0) > 0;
  display({
    version: 1,
    group: group ?? 'all',
    limits,
    stats,
    summary,
    counts,
    findings,
    changes,
    failed,
  });
  if (failed) process.exitCode = 1;
}

main().catch((error) => {
  if (json) console.log(JSON.stringify({ version: 1, failed: true, error: error.message }));
  else console.error('Quality check could not complete.', error.message);
  process.exitCode = 2;
});
