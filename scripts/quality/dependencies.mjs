import { cruise } from 'dependency-cruiser';
import { finding, slash } from './config.mjs';
import { toolJson } from './tools.mjs';

export function boundaries({ source, dependencies }) {
  const results = [];
  for (const edge of dependencies) {
    const dest = slash(edge.resolved);
    if (!/^(src|scripts)\//.test(dest)) continue;
    const related = [{ file: dest, line: 1 }];
    if (edge.circular)
      results.push(
        finding('Q401', source, dest, 1, 0, {
          related,
          cycle: edge.cycle?.map((step) => slash(step.name)),
        })
      );
    const lower = /^src\/(storage|parsers|sync|platform|workers|utils|types)\//.test(source);
    const shared = /^src\/(utils|types)\//.test(source);
    if (
      (lower && /^src\/(components\/|App\.tsx)/.test(dest)) ||
      (shared && /^src\/(storage|sync|parsers|workers)\//.test(dest))
    ) {
      results.push(finding('Q402', source, dest, 1, 0, { related }));
    }
  }
  return results;
}

export async function dependencies() {
  const { output } = await cruise(['src', 'scripts', 'vite.config.ts', 'vitest.config.ts'], {
    tsConfig: { fileName: 'tsconfig.json' },
    exclude: 'node_modules|[.](test|spec)[.]',
    ruleSet: {
      forbidden: [{ name: 'no-cycle', severity: 'error', from: {}, to: { circular: true } }],
    },
  });
  if (!output.modules.length) throw Error('Dependency graph empty');
  const issues = output.modules.flatMap(boundaries);
  const report = toolJson('knip/bin/knip.js', [
    '--config',
    'scripts/quality/knip.json',
    '--reporter',
    'json',
    '--no-exit-code',
    '--include',
    'files,exports,types,dependencies,devDependencies,unlisted',
  ]);
  for (const { file, ...groups } of report.issues) {
    for (const [type, items] of Object.entries(groups)) {
      for (const item of items) {
        issues.push(
          finding(type === 'unlisted' ? 'Q404' : 'Q403', file, type + ' ' + item.name, 1, 0, {
            line: item.line ?? 1,
          })
        );
      }
    }
  }
  return issues;
}
