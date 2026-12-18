import jscpd from 'jscpd';
import { hash, limits, slash, finding } from './config.mjs';
import { fingerprints } from './syntax.mjs';

export function astClones(index) {
  const seen = new Map();
  const result = [];
  for (const info of index.values()) {
    for (const fn of fingerprints(info)) {
      const first = seen.get(fn.key);
      if (!first) {
        seen.set(fn.key, fn);
        continue;
      }
      result.push(
        finding('Q302', fn.file, fn.name, fn.tokens, 0, {
          line: fn.line,
          related: [{ file: first.file, line: first.line, subject: first.name }],
          fingerprint: fn.key,
        })
      );
    }
  }
  return result;
}

function tokenClones(files) {
  if (!files.length) return [];
  const options = [
    '--min-lines',
    String(limits.lines),
    '--min-tokens',
    String(limits.tokens),
    '--max-lines',
    '100000',
    '--max-size',
    '10mb',
    '--similarity=' + limits.similarity,
    '--min-nodes',
    String(limits.tokens),
    '--skip-comments',
  ];
  const report = jscpd.getJscpdReport([...options, ...files]);
  if (!report.statistics.total.sources) throw Error('No jscpd inputs');
  return report.duplicates.map((pair) => {
    const [first, second] = [pair.firstFile, pair.secondFile]
      .map((side) => ({ file: slash(side.name), line: side.start, end: side.end }))
      .sort((a, b) => (a.file === b.file ? a.line - b.line : a.file < b.file ? -1 : 1));
    const similar = pair.method === 'ast';
    return finding(
      similar ? 'Q303' : 'Q301',
      first.file,
      similar ? 'similar AST' : 'copied tokens',
      pair.tokens,
      0,
      {
        line: first.line,
        end: first.end,
        related: [second],
        advisory: similar,
        similarity: pair.similarity,
        fingerprint: hash(pair.fragment.replace(/\s+/g, ' ')),
      }
    );
  });
}

export function duplicates(index) {
  const inputs = [...index.values()];
  const results = astClones(index);
  for (const test of [false, true]) {
    results.push(
      ...tokenClones(inputs.filter((info) => info.test === test).map((info) => info.file))
    );
  }
  return results;
}
