import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { git, introducedCommits, repositoryRoot } from './docs/git.mjs';
import { verdict } from './docs/verdict.mjs';

const usage =
  'Usage: node scripts/docs-verdict.mjs --commit-msg <message-file> | --range <base> <head>';

function checkMessage(cwd, messageFile) {
  const mergeHead = git(cwd, ['rev-parse', '--git-path', 'MERGE_HEAD']).trimEnd();
  if (existsSync(resolve(cwd, mergeHead))) return 0;
  const message = readFileSync(resolve(messageFile), 'utf8');
  const problem = verdict(cwd, { message });
  if (!problem) return 0;
  console.error(problem);
  return 1;
}

function checkRange(cwd, base, head) {
  let failed = false;
  for (const commit of introducedCommits(cwd, base, head)) {
    const problem = verdict(cwd, { commit });
    if (!problem) continue;
    console.error(`${commit.slice(0, 12)} ${problem}`);
    failed = true;
  }
  return failed ? 1 : 0;
}

function main(args) {
  if (args.length === 2 && args[0] === '--commit-msg') {
    return checkMessage(repositoryRoot(), args[1]);
  }
  if (args.length === 3 && args[0] === '--range') {
    return checkRange(repositoryRoot(), args[1], args[2]);
  }
  if (args.length === 1 && args[0] === '--help') {
    console.log(usage);
    return 0;
  }
  console.error(usage);
  return 2;
}

try {
  process.exitCode = main(process.argv.slice(2));
} catch (error) {
  console.error(error.stderr?.trim() || error.message);
  process.exitCode = 2;
}
