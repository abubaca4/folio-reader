import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, lstatSync, mkdirSync, realpathSync } from 'node:fs';
import path from 'node:path';

const sourcePaths = ['src', 'index.html', 'public', 'vendor/metafile-rs'];
const appEdits = [
  ...sourcePaths,
  ':(exclude,glob)src/**/*.test.*',
  ':(exclude)src/reader/performance',
  ':(exclude)src/sync/performance',
  ':(exclude)src/utils/testTiming.ts',
];

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

function untracked(cwd, paths) {
  return git(cwd, ['ls-files', '--others', '--exclude-standard', '-z', '--', ...paths]);
}

export function selectSources(cwd, requestedBase) {
  const workingTree =
    Boolean(git(cwd, ['diff', '--name-only', '-z', 'HEAD', '--', ...appEdits])) ||
    Boolean(untracked(cwd, appEdits));
  const resolveCommit = (ref) =>
    git(cwd, ['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`]).trim();
  return {
    base: resolveCommit(requestedBase ?? (workingTree ? 'HEAD' : 'HEAD^')),
    head: resolveCommit('HEAD'),
    workingTree,
  };
}

function copyCommit(cwd, scratch, target, commit) {
  const archive = path.join(scratch, path.basename(target) + '.tar');
  const paths = git(cwd, ['ls-tree', '--name-only', '-z', commit, '--', ...sourcePaths])
    .split('\0')
    .filter(Boolean);
  git(cwd, ['archive', '--format=tar', `--output=${archive}`, commit, '--', ...paths]);
  execFileSync('tar', ['-xf', archive, '-C', target], { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
}

function copyWorkingTree(cwd, target) {
  const tracked = git(cwd, ['ls-files', '--cached', '-z', '--', ...sourcePaths]);
  const files = new Set((tracked + untracked(cwd, sourcePaths)).split('\0').filter(Boolean));
  const root = realpathSync(cwd);
  for (const file of files) {
    const source = path.join(root, file);
    if (!existsSync(source)) continue;
    if (!lstatSync(source).isFile() || realpathSync(source) !== source) {
      throw Error(`Cannot snapshot linked or non-regular source file ${file}.`);
    }
    const destination = path.join(target, file);
    mkdirSync(path.dirname(destination), { recursive: true });
    copyFileSync(source, destination);
  }
}

export function prepareSources(cwd, scratch, sources) {
  const base = path.join(scratch, 'base');
  const candidate = path.join(scratch, 'candidate');
  mkdirSync(base);
  mkdirSync(candidate);
  copyCommit(cwd, scratch, base, sources.base);
  if (sources.workingTree) copyWorkingTree(cwd, candidate);
  else copyCommit(cwd, scratch, candidate, sources.head);
  return { base, candidate };
}
