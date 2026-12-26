import { execFileSync } from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { findAttributions, rolloutFiles } from './telemetry/rollouts.mjs';
import { summarizeUsage } from './telemetry/usage.mjs';

function git(args, cwd = process.cwd()) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function commits(cwd, revision) {
  const format = '--format=%H%x09%ct%x09%s';
  const history = git(['log', '--date-order', '-z', format, 'HEAD', '--'], cwd);
  const selected = revision
    ? git(['rev-parse', '--verify', '--end-of-options', `${revision}^{commit}`], cwd).trim()
    : undefined;
  const entries = history.split('\0').filter(Boolean);
  if (selected && !entries.some((entry) => entry.startsWith(`${selected}\t`))) {
    entries.unshift(git(['show', '-s', '-z', format, selected, '--'], cwd).split('\0')[0]);
  }
  return {
    history: entries.map((entry) => {
      const [hash, time, ...subject] = entry.split('\t');
      return { hash, time: Number(time) * 1000, subject: subject.join('\t') };
    }),
    selected,
  };
}

function printReport(hash, report) {
  const columns = ['Role', 'Model', 'Calls', 'Input', 'Cached', 'Uncached', 'Output', 'Reasoning'];
  const rows = report.groups.map(({ role, model, ...usage }) => [
    role,
    model,
    ...Object.values(usage),
  ]);
  rows.push(['Total', '', ...Object.values(report.total)]);
  const widths = columns.map((column, i) =>
    Math.max(column.length, ...rows.map((row) => String(row[i]).length))
  );
  console.log(`Codex usage for ${hash}`);
  for (const row of [columns, ...rows]) {
    console.log(
      row
        .map((cell, i) => String(cell).padEnd(widths[i]))
        .join('  ')
        .trimEnd()
    );
  }
  if (report.skipped) console.log(`Skipped ${report.skipped} unusable usage records.`);
}

async function main(args) {
  if (args.length === 1 && args[0] === '--help') {
    console.log('Usage: node scripts/telemetry.mjs [commit]');
    return 0;
  }
  if (args.length > 1 || args[0]?.startsWith('-')) {
    console.error('Usage: node scripts/telemetry.mjs [commit]');
    return 2;
  }
  const cwd = git(['rev-parse', '--show-toplevel']).trim();
  const { history, selected } = commits(cwd, args[0]);
  const files = await rolloutFiles(process.env.CODEX_HOME || join(homedir(), '.codex'));
  let message = selected
    ? `No commit attribution in local Codex records for ${selected}.`
    : 'No reachable Git commit has attribution in local Codex records.';
  for await (const { hash, root, ambiguous } of findAttributions({
    files,
    cwd,
    history,
    selected,
  })) {
    if (ambiguous) {
      console.error(`Ambiguous commit attribution in local Codex records for ${hash}.`);
      return 1;
    }
    const report = await summarizeUsage({ files, cwd, root });
    if (report.conflict) {
      console.error(`Conflicting Codex usage records for the turn attributed to ${hash}.`);
      return 1;
    }
    if (!report.total.calls) {
      message = 'No usable Codex usage records for the attributed turn.';
      continue;
    }
    printReport(hash, report);
    return 0;
  }
  console.error(message);
  return 1;
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch {
  console.error('Could not read local Git history or Codex session records.');
  process.exitCode = 2;
}
