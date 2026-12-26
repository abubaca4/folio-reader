// @vitest-environment node
import { expect, it } from 'vitest';
import { checkMonotonic, checkParserVersions, previousVersions } from './parserVersions.mjs';

function graph(base, family, leaf, linked = true) {
  const rows = [
    { id: 'base', counter: base, format: false, uses: [] },
    { id: 'family', counter: family, format: false, uses: ['base'] },
    { id: 'book', counter: leaf, format: true, uses: [linked ? 'family' : 'base'] },
    { id: 'other', counter: 0, format: true, uses: ['base'] },
  ];
  return previousVersions(reader({ 'src/parsers/core/versions.json': JSON.stringify(rows) }));
}

function reader(files) {
  return (path) =>
    path === 'src/types/book.ts' ? "export type BookFormat = 'book' | 'other';" : files[path];
}

it('accepts adoption from the global counter and rejects missing Git data', () => {
  const previous = previousVersions(
    reader({ 'src/parsers/registry.ts': 'export const PARSER_VERSION = 5;' })
  );
  checkMonotonic(graph(5, 0, 0), previous);
  expect(() => checkMonotonic(graph(4, 1, 1), previous)).toThrow(/base/);
  expect(() => previousVersions(reader({}))).toThrow(/legacy/);
  expect(() => previousVersions(reader({ 'src/parsers/core/versionGraph.ts': '' }))).toThrow(
    /Missing/
  );
  expect(() => checkParserVersions('unknown')).toThrow(/Git base/);
});
it('rejects malformed or missing BookFormat source and accepts the current graph', () => {
  expect(() => previousVersions(() => "export type BookFormat = 'book' | ;")).toThrow(
    'src/types/book.ts: Type expected.'
  );
  expect(() => previousVersions(() => undefined)).toThrow('Missing src/types/book.ts');
  expect(() => checkParserVersions()).not.toThrow();
});
it('checks individual counters even when totals grow', () => {
  const previous = graph(5, 2, 1);
  checkMonotonic(graph(6, 2, 1), previous);
  expect(() => checkMonotonic(graph(6, 1, 2), previous)).toThrow(/counters regression for family/);
  expect(() => checkMonotonic(graph(7, 2, 0), previous)).toThrow(/counters regression for book/);
  expect(() => checkMonotonic(graph(5, 2, 1, false), previous)).toThrow(/totals regression/);
  const missing = graph(6, 2, 1);
  missing.counters.delete('family');
  expect(() => checkMonotonic(missing, previous)).toThrow(/family/);
});
