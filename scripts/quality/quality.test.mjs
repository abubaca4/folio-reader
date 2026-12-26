// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { compareDebt, identify, snapshot } from './baseline.mjs';
import { finding, limits } from './config.mjs';
import { boundaries } from './dependencies.mjs';
import { astClones } from './duplicates.mjs';
import { structure } from './structure.mjs';
import { fingerprints, parse } from './syntax.mjs';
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
    const sample = (name, prop = 'size', parent = 'A') =>
      'function read(' +
      name +
      '){\nclass Wrapper extends ' +
      parent +
      ' {}\n' +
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
    add('c.ts', sample('document', 'size', 'B'));
    expect(astClones(index)).toMatchObject([
      { rule: 'Q302', file: 'c.ts', related: [{ file: 'a.ts' }] },
    ]);
  });
  it('fails closed on malformed input and failed analyzers', () => {
    expect(() => parse('broken.ts', 'function f() { const n = ; }')).toThrow(
      'broken.ts: Expression expected.'
    );
    expect(() => parse('broken.mjs', '/*')).toThrow("broken.mjs: '*/' expected.");
    expect(() => toolJson('oxlint/bin/oxlint', ['--invalid-quality-option'])).toThrow(/failed/);
  });
  it('finds the innermost function using Oxlint byte offsets', () => {
    const text =
      '\uFEFF// Header\r\nfunction outer() { const note = "\u0416\u{1F600}"; function inner() { return note; } }';
    const info = parse('unicode.ts', text);
    const offset = Buffer.byteLength(text.slice(0, text.indexOf('return')));
    expect(info.enclosing({ offset, line: 2 })).toMatchObject({
      name: 'outer / inner',
      line: 2,
      start: text.indexOf('function inner'),
      end: text.lastIndexOf('} }') + 1,
    });
  });
  it('preserves normalized closing tags and fragments in JSX fingerprints', () => {
    const text = [
      'function render() {',
      '  return <>',
      ...Array.from({ length: 10 }, (_, i) => '    <span key={' + i + '}>Label</span>'),
      '  </>;',
      '}',
    ].join('\n');
    expect(fingerprints(parse('view.tsx', text))).toMatchObject([
      { name: 'render', tokens: 150, key: 'code:e5fda38a16c4aa5c855b' },
    ]);
  });
});
