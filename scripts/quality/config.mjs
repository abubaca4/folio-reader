import { readdirSync } from 'node:fs';
import { createHash } from 'node:crypto';

export const limits = {
  code: 500,
  test: 1000,
  css: 700,
  files: 15,
  function: 100,
  testFunction: 150,
  complexity: 15,
  mean: 6,
  depth: 4,
  params: 6,
  tokens: 70,
  lines: 8,
  similarity: 0.9,
};
export const roots = ['src', 'scripts', 'vite.config.ts', 'vitest.config.ts'];
export const isTest = (file) => /\.(test|spec)\.[^.]+$/.test(file);
export const slash = (file) => file.replaceAll('\\', '/');
export const hash = (value) => createHash('sha256').update(value).digest('hex').slice(0, 20);

export function sourceFiles() {
  return roots
    .flatMap((root) =>
      root.endsWith('.ts')
        ? [root]
        : readdirSync(root, { recursive: true, withFileTypes: true })
            .filter((entry) => entry.isFile() && /\.(?:[cm]?[jt]sx?|css)$/.test(entry.name))
            .map((entry) => slash(entry.parentPath) + '/' + entry.name)
    )
    .sort();
}

const advice = {
  Q101: 'Split by responsibility. Move related behavior, types and tests together. Do not compress lines.',
  Q102: 'Group siblings by feature or format and update imports. Avoid numbered folders.',
  Q103: 'Extract a named operation, component or hook. Keep the caller focused on orchestration.',
  Q104: 'Use a cohesive options object or split independent operations.',
  Q105: 'Use guard clauses or extract a nested decision with an explicit result.',
  Q106: 'Review folder depth and fan-out. Prefer meaningful feature boundaries.',
  Q107: 'Choose a descriptive responsibility instead of a catch-all or numbered part.',
  Q201: 'Separate parsing cases or decision branches. Cover each outcome before refactoring.',
  Q202: 'Start with the most complex functions. Do not add trivial wrappers to lower the mean.',
  Q301: 'Compare both blocks. Share the operation or test fixture when the behavior matches.',
  Q302: 'Compare function inputs and side effects. Extract shared logic and test both callers.',
  Q303: 'Review similar syntax trees. Keep independent behavior separate if the similarity is incidental.',
  Q401: 'Break the cycle by moving a shared contract down or injecting the dependency.',
  Q402: 'Move UI or provider access behind a lower-level interface or inject it from the caller.',
  Q403: 'Verify dynamic entry points and external consumers before removing an unused item.',
  Q404: 'Declare the imported package directly or correct its import path.',
};

export function finding(rule, file, subject, value = 1, limit = 0, extra = {}) {
  return {
    rule,
    file: slash(file),
    line: 1,
    subject,
    value,
    limit,
    action: advice[rule],
    ...extra,
  };
}
