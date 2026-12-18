import { mkdtempSync, writeFileSync, rmSync, rmdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { limits, roots, slash, finding } from './config.mjs';
import { toolJson } from './tools.mjs';

function diagnostics() {
  const dir = mkdtempSync(path.join(tmpdir(), 'folio-lint-'));
  const config = path.join(dir, 'metrics.json');
  const lines = { skipBlankLines: true, skipComments: true };
  const rules = {
    complexity: ['error', { max: 0, variant: 'classic' }],
    'max-depth': ['error', limits.depth],
    'max-params': ['error', limits.params],
    'max-lines': ['error', { ...lines, max: Math.min(limits.code, limits.test) }],
    'max-lines-per-function': [
      'error',
      { ...lines, max: Math.min(limits.function, limits.testFunction) },
    ],
  };
  try {
    writeFileSync(config, JSON.stringify({ categories: { correctness: 'off' }, rules }));
    return toolJson('oxlint/bin/oxlint', ['-c', config, '-f', 'json', ...roots], [0, 1])
      .diagnostics;
  } finally {
    rmSync(config);
    rmdirSync(dir);
  }
}

function measurement(code, test, message) {
  if (code === 'eslint(complexity)') return ['Q201', limits.complexity, /complexity of (\d+)/];
  const cap = test ? limits.testFunction : limits.function;
  const table = {
    'eslint(max-lines)': ['Q101', test ? limits.test : limits.code],
    'eslint(max-lines-per-function)': ['Q103', cap],
    'eslint(max-depth)': ['Q105', limits.depth],
    'eslint(max-params)': ['Q104', limits.params],
  };
  if (!table[code]) throw Error(code + ': ' + message);
  return [...table[code], /\((\d+)\)/];
}

function locate(info, rule, span) {
  if (rule === 'Q101') return { subject: 'lines', line: 1 };
  const fn = info.enclosing(span);
  if (info.test && fn?.suite && rule === 'Q103') return null;
  return { subject: fn?.name ?? 'module', line: span.line };
}

export function metrics(index) {
  const issues = [];
  let total = 0,
    count = 0,
    peak = 0;
  for (const { filename, code, message, labels } of diagnostics()) {
    const file = slash(filename);
    const info = index.get(file);
    if (!info) throw Error('Unexpected analyzer input ' + file);
    const [rule, limit, pattern] = measurement(code, info.test, message);
    const value = Number(message.match(pattern)?.[1]);
    if (!Number.isFinite(value)) throw Error('Unknown metric: ' + message);
    if (rule === 'Q201' && !info.test && !message.startsWith('class ')) {
      count++;
      total += value;
      peak = Math.max(peak, value);
    }
    if (value <= limit) continue;
    const location = locate(info, rule, labels[0].span);
    if (location)
      issues.push(finding(rule, file, location.subject, value, limit, { line: location.line }));
  }
  if (!count) throw Error('Oxlint reported no functions');
  const mean = total / count;
  if (mean > limits.mean) issues.push(finding('Q202', 'project', 'mean', mean, limits.mean));
  return { issues, stats: { functions: count, mean, peak } };
}
