import { readFileSync } from 'node:fs';
import path from 'node:path';
import { finding, limits } from './config.mjs';

export function structure(files) {
  const results = [];
  const groups = Object.groupBy(files, (file) => path.posix.dirname(file));
  for (const [dir, entries] of Object.entries(groups)) {
    if (entries.length > limits.files)
      results.push(finding('Q102', dir, 'files', entries.length, limits.files));
  }
  const dirs = new Set();
  for (const file of files) {
    const parts = file.split('/');
    for (let i = 1; i < parts.length; i++) dirs.add(parts.slice(0, i).join('/'));
    if (/(?:^|\/)(?:misc|other|utils\d+)(?:\/|$)|part\d+\./i.test(file))
      results.push(finding('Q107', file, 'name', 1, 0, { advisory: true }));
    if (!file.endsWith('.css')) continue;
    const lines = readFileSync(file, 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .split('\n')
      .filter((l) => l.trim()).length;
    if (lines > limits.css) results.push(finding('Q101', file, 'CSS lines', lines, limits.css));
  }
  const children = Object.groupBy(dirs, (d) => path.posix.dirname(d));
  for (const dir of dirs) {
    const depth = dir.split('/').length;
    const count = children[dir]?.length ?? 0;
    if (depth > 5)
      results.push(finding('Q106', dir, 'directory depth', depth, 5, { advisory: true }));
    if (count > limits.files)
      results.push(finding('Q106', dir, 'subdirectories', count, limits.files, { advisory: true }));
  }
  return results;
}
