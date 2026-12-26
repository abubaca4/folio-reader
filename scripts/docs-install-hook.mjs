import { existsSync, readdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { git, hookPath, repositoryRoot } from './docs/git.mjs';

function configuredPath(cwd) {
  try {
    return git(cwd, ['config', '--null', '--get', 'core.hooksPath']).slice(0, -1);
  } catch (error) {
    if (error.status === 1 && !error.stderr) return undefined;
    throw error;
  }
}

function install() {
  const cwd = repositoryRoot();
  const wanted = dirname(hookPath);
  if (!existsSync(resolve(cwd, hookPath))) {
    throw new Error(
      'Tracked documentation hook is missing. Run the installer from a checkout containing it.'
    );
  }
  const current = configuredPath(cwd);
  if (current === wanted) {
    console.log('Documentation hook is already installed.');
    return;
  }
  if (current !== undefined) {
    throw new Error(
      'Git already has a configured core.hooksPath. See docs/documentation.md to add the check to your current hook.'
    );
  }
  const defaults = git(cwd, ['rev-parse', '--git-path', 'hooks']).trimEnd();
  const hooks = resolve(cwd, defaults);
  if (existsSync(hooks) && readdirSync(hooks).some((entry) => !entry.endsWith('.sample'))) {
    throw new Error(
      'Git already has entries in its hooks directory. See docs/documentation.md to add the check to your current hook.'
    );
  }
  git(cwd, ['config', '--local', 'core.hooksPath', wanted]);
  console.log('Installed the documentation hook.');
}

try {
  install();
} catch (error) {
  console.error(error.stderr?.trim() || error.message);
  process.exitCode = 1;
}
