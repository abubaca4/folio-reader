import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { readJson } from './tools.mjs';

const baselineFile = 'quality-baseline.json';
const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

function identity(item) {
  const parts = [item.rule, item.file, item.subject];
  if (item.fingerprint) parts.push(item.related[0].file, item.fingerprint);
  return parts.map((part) => part.replaceAll('%', '%25').replaceAll('|', '%7C')).join('|');
}

export function identify(issues) {
  const counts = new Map();
  return issues
    .map((item) => ({ ...item, id: identity(item) }))
    .sort((a, b) => compare(a.id, b.id) || b.value - a.value || a.line - b.line)
    .map((item) => {
      const n = (counts.get(item.id) ?? 0) + 1;
      counts.set(item.id, n);
      return n === 1 ? item : { ...item, id: item.id + '|#' + n };
    });
}

export function snapshot(items) {
  return Object.fromEntries(items.filter((x) => !x.advisory).map((x) => [x.id, x.value]));
}

function validate(data) {
  if (
    data?.version !== 1 ||
    !data.allowances ||
    Array.isArray(data.allowances) ||
    typeof data.allowances !== 'object'
  )
    throw Error('Expected version 1 and an allowances object in ' + baselineFile);
  for (const [id, n] of Object.entries(data.allowances)) {
    if (!/^Q\d{3}\|/.test(id) || !Number.isFinite(n) || n <= 0)
      throw Error('Invalid allowance ' + id);
  }
  return data.allowances;
}

function gitBaseline(ref = 'HEAD') {
  if (!/^(HEAD|[a-f0-9]{40})$/i.test(ref))
    throw Error('QUALITY_BASE must be HEAD or a full commit SHA');
  const git = (...args) => execFileSync('git', args, { encoding: 'utf8' });
  const files = git('ls-tree', '--name-only', ref, '--', baselineFile, 'scripts/quality/check.mjs');
  if (!files.trim()) return null; // Initial adoption only.
  if (!files.includes(baselineFile)) throw Error('Missing baseline at ' + ref);
  return validate(JSON.parse(git('show', ref + ':' + baselineFile)));
}

export function compareDebt(items, current, base) {
  const changes = [];
  const remaining = snapshot(items);
  for (const [id, n] of Object.entries(current)) {
    if (base !== null && n > (base[id] ?? 0))
      changes.push({ id, reason: 'raised', value: n, previous: base[id] ?? 0 });
    if (n > (remaining[id] ?? 0))
      changes.push({ id, reason: 'stale', value: n, actual: remaining[id] ?? 0 });
  }
  const findings = items.map((item) => {
    const allowance = current[item.id] ?? 0;
    const status = item.advisory
      ? 'review'
      : !allowance
        ? 'new'
        : item.value > allowance
          ? 'worse'
          : 'known';
    return { ...item, status, allowance };
  });
  return { findings, changes };
}

export function assess(items, prune) {
  const base = gitBaseline(process.env.QUALITY_BASE);
  const current = validate(readJson(baselineFile));
  const result = compareDebt(items, current, base);
  if (!prune) return result;
  if (result.changes.some((c) => c.reason === 'raised') || result.findings.some(isRegression))
    throw Error(
      'Refusing to update allowances. Run npm run quality and resolve regressions first.'
    );
  const allowances = snapshot(items);
  writeFileSync(baselineFile, JSON.stringify({ version: 1, allowances }, null, 2) + '\n');
  return compareDebt(items, allowances, base);
}

export const isRegression = (item) => item.status === 'new' || item.status === 'worse';
