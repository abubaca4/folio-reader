import { expect, it } from 'vitest';
import type { BookFormat } from '@/types/book';
import { parserVersion } from '../core/parserVersion';
import { versionTotals } from '../core/versionGraph';
import nodes from '../core/versions.json';

const installed = {
  fb2: 6,
  fb3: 5,
  epub: 5,
  docx: 8,
  txt: 5,
  md: 6,
  doc: 7,
  rtf: 6,
  pdf: 5,
  djvu: 6,
} satisfies Record<BookFormat, number>;
const formats = Object.keys(installed) as BookFormat[];
const shared: Record<string, string[]> = {
  base: formats,
  html: ['fb2', 'fb3', 'epub', 'docx', 'txt', 'md', 'doc', 'rtf'],
  xml: ['fb2', 'fb3', 'epub', 'docx'],
  xmlProlog: ['fb2', 'fb3', 'docx'],
  language: ['fb2', 'fb3', 'epub'],
  xmlPackage: ['fb3', 'epub', 'docx'],
  legacyWord: ['doc', 'rtf'],
  fixedPage: ['pdf', 'djvu'],
};

it.each(formats)('targets %s at the installed version', (format) => {
  expect(parserVersion(format)).toBe(installed[format]);
});

it.each(nodes)('counts $id once and only where used', (node) => {
  const changed = nodes.map((n) => (n === node ? { ...n, counter: n.counter + 1 } : n));
  const totals = versionTotals(changed, formats);
  const affected = node.format ? [node.id] : shared[node.id]!;
  for (const format of formats) {
    expect(totals.get(format)).toBe(installed[format] + Number(affected.includes(format)));
  }
});

it.each([-1, 1.2, Infinity, Number.MAX_SAFE_INTEGER + 1, NaN])('rejects counter %s', (counter) => {
  expect(() => versionTotals([{ ...nodes[0]!, counter }, ...nodes.slice(1)], formats)).toThrow(
    /counter/
  );
});

it('rejects incomplete, cyclic and unsafe graphs', () => {
  const extra = { id: 'extra', counter: 0, format: false, uses: ['base'] };
  const check = (invalid: typeof nodes, reason: RegExp) =>
    expect(() => versionTotals(invalid, formats)).toThrow(reason);
  check(nodes.slice(0, -1), /format mismatch/);
  check([...nodes, nodes[0]!], /duplicate ID/);
  check([...nodes, { ...extra, uses: ['extra'] }], /cycle/);
  check([...nodes, { ...extra, uses: ['unknown'] }], /dependency/);
  check([...nodes, { ...extra, uses: [] }], /total/);
  check([...nodes, { ...extra, counter: Number.MAX_SAFE_INTEGER }], /total/);
  check([...nodes, { ...extra, format: true }], /format mismatch/);
});
