// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { compareDebt, identify, snapshot } from './baseline.mjs';
import { finding, limits } from './config.mjs';
import { boundaries } from './dependencies.mjs';
import { astClones } from './duplicates.mjs';
import { structure } from './structure.mjs';
import { parse } from './syntax.mjs';
import { toolJson } from './tools.mjs';

const item = (value = 18, name = 'read', line = 1) =>
  finding('Q201', 'src\\read.ts', name, value, limits.complexity, { line });
const initial = snapshot(identify([item()]));

describe('quality allowances', () => {
  it('tracks functions independently of line offsets and normalizes separators', () => {
    const data = identify([item(18, 'read', 82), item(16, 'other', 9)]);
    const result = compareDebt(data, initial, initial);
    expect(result.findings.map((f) => [f.subject, f.status])).toEqual([
      ['other', 'new'],
      ['read', 'known'],
    ]);
    expect(result.changes).toEqual([]);
    expect(data[0].file).toBe('src/read.ts');
  });
  it('blocks increased metrics and increasing the budget to match', () => {
    const worse = identify([item(19)]);
    expect(compareDebt(worse, initial, initial).findings[0].status).toBe('worse');
    expect(compareDebt(worse, snapshot(worse), initial).changes).toMatchObject([
      { reason: 'raised', previous: 18 },
    ]);
    expect(compareDebt(worse, snapshot(worse), {}).changes[0].reason).toBe('raised');
  });
  it('requires removing or shrinking an obsolete allowance', () => {
    const reduced = identify([item(16)]);
    expect(compareDebt(reduced, initial, initial).changes).toMatchObject([
      { reason: 'stale', actual: 16 },
    ]);
    expect(compareDebt(reduced, snapshot(reduced), initial).changes).toEqual([]);
    expect(compareDebt([], initial, initial).changes[0].actual).toBe(0);
    expect(compareDebt([], {}, initial).changes).toEqual([]);
  });
  it('does not merge repeated findings or grandfather review suggestions', () => {
    const findings = identify([item(16), item(19), { ...item(20, 'review'), advisory: true }]);
    expect(Object.values(snapshot(findings))).toEqual([19, 16]);
    expect(compareDebt(findings, initial, initial).findings.map((f) => f.status)).toEqual([
      'worse',
      'new',
      'review',
    ]);
  });
});

describe('architecture diagnostics', () => {
  it('counts direct source files and reports a meaningful folder remedy', () => {
    const files = Array.from({ length: 15 }, (_, i) => 'src/books/' + i + '.ts');
    expect(structure([...files, 'src/books/formats/txt.ts'])).toEqual([]);
    expect(structure([...files, 'src/books/next.test.ts'])).toMatchObject([
      { rule: 'Q102', value: 16, limit: 15, action: expect.stringContaining('feature') },
    ]);
  });
  it('reports both the cycle and a forbidden lower-layer import', () => {
    const edge = {
      resolved: 'src/components/Book.tsx',
      circular: true,
      cycle: [{ name: 'src/parsers/text.ts' }],
    };
    expect(
      boundaries({ source: 'src/parsers/text.ts', dependencies: [edge] }).map((x) => x.rule)
    ).toEqual(['Q401', 'Q402']);
    expect(
      boundaries({
        source: 'src/components/Book.tsx',
        dependencies: [{ resolved: 'src/parsers/text.ts' }],
      })
    ).toEqual([]);
  });
  it('normalizes local names while retaining properties and separating tests', () => {
    const sample = (name, prop = 'size') =>
      'function read(' +
      name +
      '){\n' +
      Array.from({ length: 14 }, (_, i) => 'consume(' + name + '.' + prop + ', ' + i + ');').join(
        '\n'
      ) +
      '\n}';
    const index = new Map();
    const add = (file, text) => index.set(file, parse(file, text));
    add('a.ts', sample('book'));
    add('b.ts', sample('file', 'width'));
    add('a.test.ts', sample('file'));
    expect(astClones(index)).toEqual([]);
    add('c.ts', sample('document'));
    expect(astClones(index)).toMatchObject([
      { rule: 'Q302', file: 'c.ts', related: [{ file: 'a.ts' }] },
    ]);
  });
  it('fails closed on malformed input and failed analyzers', () => {
    expect(() => parse('broken.ts', 'function {')).toThrow(/broken.ts/);
    expect(() => toolJson('oxlint/bin/oxlint', ['--invalid-quality-option'])).toThrow(/failed/);
  });
});
