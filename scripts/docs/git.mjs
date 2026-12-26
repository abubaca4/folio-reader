import { execFileSync } from 'node:child_process';

export const hookPath = '.githooks/commit-msg';

export function git(cwd, args, input) {
  return execFileSync('git', args, {
    cwd,
    input,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
}

export function repositoryRoot() {
  return git(process.cwd(), ['rev-parse', '--show-toplevel']).trimEnd();
}

function commitId(cwd, revision) {
  try {
    return git(cwd, ['rev-parse', '--verify', '--end-of-options', `${revision}^{commit}`]).trim();
  } catch {
    throw new Error(`Missing Git commit ${revision}. Fetch the exact revision and retry.`);
  }
}

function lines(text) {
  return text.trim().split('\n').filter(Boolean);
}

export function introducedCommits(cwd, from, to) {
  const head = commitId(cwd, to);
  const base = /^0+$/.test(from) ? undefined : commitId(cwd, from);
  const [adoption] = lines(
    git(cwd, [
      'log',
      '--format=%H',
      '--full-history',
      '--no-renames',
      '--diff-filter=A',
      '--reverse',
      head,
      '--',
      hookPath,
    ])
  );
  if (!adoption) return [];
  const postAdoption = [
    adoption,
    ...lines(
      git(cwd, ['rev-list', '--reverse', '--no-merges', '--ancestry-path', `${adoption}..${head}`])
    ),
  ];
  if (!base) return postAdoption;
  const introduced = new Set(lines(git(cwd, ['rev-list', '--no-merges', `${base}..${head}`])));
  return postAdoption.filter((commit) => introduced.has(commit));
}

export function changes(cwd, commit) {
  const format = ['--raw', '--no-abbrev', '--find-renames=100%', '-z'];
  const args = commit
    ? ['diff-tree', '--root', '--no-commit-id', '-r', ...format, commit, '--']
    : ['diff', '--cached', ...format, '--'];
  const fields = git(cwd, args).split('\0');
  const entries = [];
  for (let i = 0; i < fields.length - 1;) {
    const [, mode, before, after, status] = fields[i++].split(' ');
    const original = fields[i++];
    const path = status.startsWith('R') || status.startsWith('C') ? fields[i++] : original;
    entries.push({
      original,
      path,
      status,
      contentChanged: before !== after && mode.startsWith('100'),
    });
  }
  return entries;
}
