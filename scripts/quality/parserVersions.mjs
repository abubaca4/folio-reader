import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import * as ts from 'typescript/ast';
import { versionTotals } from '../../src/parsers/core/versionGraph.ts';
import { withCompiler, withSource } from './compiler.mjs';
import { readJson } from './tools.mjs';

const config = 'src/parsers/core/versions.json';
const types = 'src/types/book.ts';

function bookFormats(text) {
  if (text === undefined) throw Error('Missing ' + types);
  return withCompiler((api) =>
    withSource(api, types, text, (file) => {
      const alias = file.statements.find(
        (node) => ts.isTypeAliasDeclaration(node) && node.name.text === 'BookFormat'
      );
      if (!alias || !ts.isUnionTypeNode(alias.type)) throw Error('Expected BookFormat union');
      return alias.type.types.map((node) => {
        if (!ts.isLiteralTypeNode(node) || !ts.isStringLiteral(node.literal))
          throw Error('Expected literal book format');
        return node.literal.text;
      });
    })
  );
}

function validate(nodes, formats) {
  const totals = versionTotals(nodes, formats);
  const counters = new Map(nodes.map((n) => [n.id, n.counter]));
  return { totals, counters };
}

export function checkMonotonic(current, previous) {
  for (const field of ['counters', 'totals']) {
    for (const [id, before] of previous[field]) {
      const after = current[field].get(id);
      if (after === undefined || after < before) {
        throw Error(
          'Parser ' + field + ' regression for ' + id + ' (' + before + ' to ' + after + ')'
        );
      }
    }
  }
}

export function previousVersions(read) {
  const formats = bookFormats(read(types));
  const data = read(config);
  if (data !== undefined) return validate(JSON.parse(data), formats);
  if (read('src/parsers/core/versionGraph.ts') !== undefined)
    throw Error('Missing parser version graph');
  const legacy = read('src/parsers/core/version.ts') ?? read('src/parsers/registry.ts');
  const value = /^export const PARSER_VERSION = (\d+);/m.exec(legacy ?? '')?.[1];
  if (!value) throw Error('Unknown legacy parser version');
  const version = Number(value);
  return {
    counters: new Map([['base', version]]),
    totals: new Map(formats.map((id) => [id, version])),
  };
}

export function checkParserVersions(ref = process.env.QUALITY_BASE ?? 'HEAD') {
  if (!/^(HEAD|[a-f0-9]{40})$/i.test(ref)) throw Error('Invalid parser Git base');
  const git = (...args) => execFileSync('git', args, { encoding: 'utf8' });
  const files = new Set(
    git('ls-tree', '-r', '--name-only', ref, '--', 'src/parsers', types).split('\n')
  );
  const previous = previousVersions((path) =>
    files.has(path) ? git('show', ref + ':' + path) : undefined
  );
  const current = validate(readJson(config), bookFormats(readFileSync(types, 'utf8')));
  checkMonotonic(current, previous);
}
