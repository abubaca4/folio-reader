// @vitest-environment node
import { spawnSync } from 'node:child_process';
import { chmod, copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const root = fileURLToPath(new URL('../../', import.meta.url));
const cli = join(root, 'scripts/docs-verdict.mjs');
const installer = join(root, 'scripts/docs-install-hook.mjs');
const hook = '.githooks/commit-msg';
const valid =
  'Docs-Impact: not-required\nDocs-Reason: Existing workflow applies to this implementation change.';
const updated =
  'Docs-Impact: updated\nDocs-Reason: Explain the changed behavior in the reader guide.';

describe('documentation commit decisions', () => {
  let cwd;

  function run(program, args) {
    const env = Object.fromEntries(
      Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key))
    );
    env.GIT_CONFIG_GLOBAL = join(cwd, 'empty.gitconfig');
    env.GIT_CONFIG_NOSYSTEM = '1';
    return spawnSync(program, args, {
      cwd,
      encoding: 'utf8',
      env,
    });
  }

  function git(...args) {
    const result = run('git', args);
    if (result.status !== 0) throw new Error(result.stderr || result.error?.message);
    return result.stdout.trim();
  }

  function commit(message, trailers) {
    const args = trailers ? ['-m', trailers] : [];
    return run('git', ['commit', '-m', message, ...args]);
  }

  function checkedCommit(message, trailers) {
    const result = commit(message, trailers);
    if (result.status !== 0) throw new Error(result.stderr);
    return git('rev-parse', 'HEAD');
  }

  async function write(path, content) {
    const target = join(cwd, path);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, content);
  }

  async function stage(path, content) {
    await write(path, content);
    git('add', '--', path);
  }

  async function installFiles() {
    for (const path of [
      hook,
      'scripts/docs-verdict.mjs',
      'scripts/docs/git.mjs',
      'scripts/docs/verdict.mjs',
    ]) {
      const target = join(cwd, path);
      await mkdir(dirname(target), { recursive: true });
      await copyFile(join(root, path), target);
    }
    await chmod(join(cwd, hook), 0o755);
    git('add', '--chmod=+x', hook);
    git('add', 'scripts');
    return checkedCommit('introduce the documentation check', valid);
  }

  beforeEach(async () => {
    cwd = await mkdtemp(join(tmpdir(), 'folio-docs-'));
    await write('empty.gitconfig', '');
    git('init', '-b', 'main');
    git('config', 'user.email', 'test@example.invalid');
    git('config', 'user.name', 'Test');
    await stage('src/reader.js', 'export const page = 1;\n');
    checkedCommit('historical code');
  });

  afterEach(async () => {
    await rm(cwd, { force: true, recursive: true });
  });

  it('installs the local hook and accepts docs-only commits and recorded decisions', async () => {
    await installFiles();
    expect(run(process.execPath, [installer]).status).toBe(0);
    expect(run(process.execPath, [installer]).stdout).toContain('already installed');
    expect(git('config', '--local', '--get', 'core.hooksPath')).toBe('.githooks');
    await stage('README.md', '# Guide\n');
    checkedCommit('add project guide');
    await stage('src/reader.js', 'export const page = 2;\n');
    expect(commit('missing decision').stderr).toContain('Review docs/reader.md');
    expect(commit('short reason', 'Docs-Impact: not-required\nDocs-Reason: TBD').status).toBe(1);
    expect(commit('duplicate decision', `${valid}\nDocs-Impact: already-covered`).status).toBe(1);
    await write(
      'message.txt',
      'document existing coverage\r\n\r\nDocs-Impact: already-covered\r\nDocs-Reason: The existing reader guide covers this navigation.\r\n'
    );
    git('commit', '-F', 'message.txt');
  });

  it('requires staged guide content for an updated decision', async () => {
    await installFiles();
    await stage('README.md', '# Initial test guide\n');
    checkedCommit('add initial guide');
    expect(run(process.execPath, [installer]).status).toBe(0);
    await write('README.md', '# Staged change to the guide\n');
    await stage('PROGRESS.md', 'Work in progress\n');
    await stage('src/reader.js', 'export const page = 2;\n');
    expect(commit('change reader', updated).stderr).toContain(
      'requires added or edited documentation'
    );
    git('add', 'README.md');
    await write('README.md', '# Unstaged follow-up\n');
    checkedCommit('change reader and guide', updated);
    expect(git('show', 'HEAD:README.md')).toBe('# Staged change to the guide');
  });

  it('excludes an exact guide rename from updated decisions', async () => {
    await installFiles();
    await stage('README.md', '# Existing guide\n');
    checkedCommit('add guide');
    expect(run(process.execPath, [installer]).status).toBe(0);
    git('mv', 'README.md', 'MANUAL.md');
    await stage('src/reader.js', 'export const page = 2;\n');
    expect(commit('change reader and rename guide', updated).status).toBe(1);
  });

  it('validates message-only amendments against the changes in HEAD', async () => {
    await installFiles();
    expect(run(process.execPath, [installer]).status).toBe(0);
    await stage('src/reader.js', 'export const page = 2;\n');
    await stage('README.md', '# Updated guide\n');
    const original = checkedCommit('change reader and guide', updated);
    const rejected = run('git', ['commit', '--amend', '-m', 'remove documentation trailers']);
    expect(rejected.status).toBe(1);
    expect(rejected.stderr).toContain('Add Docs-Impact');
    expect(git('rev-parse', 'HEAD')).toBe(original);
    git('commit', '--amend', '-m', 'reword reader and guide change', '-m', updated);
    expect(git('log', '-1', '--format=%B')).toContain(updated);
  });

  it('preserves both configured and default hooks', async () => {
    await installFiles();
    git('config', '--local', 'core.hooksPath', 'custom-hooks');
    expect(run(process.execPath, [installer]).status).toBe(1);
    expect(git('config', '--local', '--get', 'core.hooksPath')).toBe('custom-hooks');
    git('config', '--local', '--unset', 'core.hooksPath');
    await write('.git/hooks/pre-commit', '#!/bin/sh\nexit 0\n');
    expect(run(process.execPath, [installer]).stderr).toContain('already has entries');
    expect(run('git', ['config', '--local', '--get', 'core.hooksPath']).status).toBe(1);
  });

  it('audits each introduced code commit and handles adoption, new branches and missing bases', async () => {
    const adoption = await installFiles();
    await stage('src/reader.js', 'export const page = 5;\n');
    const laterBase = checkedCommit('valid code after adoption', valid);
    await stage('src/reader.js', 'export const page = 2;\n');
    const invalid = checkedCommit('code without trailers');
    await stage('README.md', '# Guide\n');
    checkedCommit('documentation only');
    await stage('src/reader.js', 'export const page = 3;\n');
    checkedCommit('code with trailers', valid);
    const all = run(process.execPath, [cli, '--range', '0'.repeat(40), 'HEAD']);
    expect(all.status).toBe(1);
    expect(all.stderr.match(/^[a-f0-9]{12}/gm)).toEqual([invalid.slice(0, 12)]);
    const afterAdoption = run(process.execPath, [cli, '--range', laterBase, 'HEAD']);
    expect(afterAdoption.status).toBe(1);
    expect(afterAdoption.stderr.match(/^[a-f0-9]{12}/gm)).toEqual([invalid.slice(0, 12)]);
    expect(run(process.execPath, [cli, '--range', invalid, 'HEAD']).status).toBe(0);
    const missing = run(process.execPath, [cli, '--range', 'a'.repeat(40), 'HEAD']);
    expect(missing.status).toBe(2);
    expect(missing.stderr).toContain('Fetch the exact revision');
    git('switch', '-c', 'topic', adoption);
    await stage('src/reader.js', 'export const page = 4;\n');
    checkedCommit('valid code on topic', valid);
    expect(run(process.execPath, [cli, '--range', 'main', 'HEAD']).status).toBe(0);
  });

  it('skips merge decisions while checking the introduced non-merge commits', async () => {
    const base = await installFiles();
    git('switch', '-c', 'topic');
    await stage('src/topic.js', 'export const topic = 1;\n');
    const invalid = checkedCommit('topic change without trailers');
    git('switch', 'main');
    expect(run(process.execPath, [installer]).status).toBe(0);
    git('merge', '--no-ff', '--no-edit', 'topic');
    const check = run(process.execPath, [cli, '--range', base, 'HEAD']);
    expect(check.status).toBe(1);
    expect(check.stderr.match(/^[a-f0-9]{12}/gm)).toEqual([invalid.slice(0, 12)]);
  });
});
