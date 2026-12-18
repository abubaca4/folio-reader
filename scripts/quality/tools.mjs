import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

export function toolJson(script, args, codes = [0]) {
  const result = spawnSync(process.execPath, ['node_modules/' + script, ...args], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  if (!codes.includes(result.status))
    throw Error(
      script + ' failed (' + result.status + '): ' + (result.stderr || result.stdout).slice(0, 1200)
    );
  return JSON.parse(result.stdout);
}

export const readJson = (file) => JSON.parse(readFileSync(file, 'utf8'));
