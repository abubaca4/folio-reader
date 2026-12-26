import * as ts from 'typescript/ast';
import { readFileSync } from 'node:fs';
import { hash, isTest, limits } from './config.mjs';
import { withCompiler, withSource } from './compiler.mjs';

function functionName(node) {
  if (node.name) return node.name.getText();
  const parent = node.parent;
  if (parent.name) return parent.name.getText();
  if (!ts.isCallExpression(parent)) return 'callback';
  const callee = parent.expression.getText().split('(')[0].slice(-60);
  const label = parent.arguments[0];
  return label && ts.isStringLiteral(label) ? callee + ' ' + label.text.slice(0, 80) : callee;
}

function indexFunctions(source) {
  const functions = [];
  const counts = new Map();
  function visit(node, scope) {
    if (ts.isClassDeclaration(node) && node.name) scope = node.name.text;
    if (ts.isFunctionLike(node) && node.body) {
      const name = functionName(node);
      const key = scope ? scope + ' / ' + name : name;
      const occurrence = (counts.get(key) ?? 0) + 1;
      counts.set(key, occurrence);
      scope = key + (occurrence > 1 ? ' #' + occurrence : '');
      functions.push({
        node,
        name: scope,
        suite: /^(describe|suite)\b/.test(name),
        start: node.getStart(),
        end: node.end,
        line: source.getLineAndCharacterOfPosition(node.getStart()).line + 1,
      });
    }
    node.forEachChild((child) => visit(child, scope));
  }
  visit(source, '');
  return functions;
}

function locateFunction(text, functions, starts) {
  const bytes = Buffer.from(text);
  const byteStarts = [0];
  for (let i = 1; i < starts.length; i++) {
    byteStarts.push(byteStarts[i - 1] + Buffer.byteLength(text.slice(starts[i - 1], starts[i])));
  }
  return ({ offset, line }) => {
    const start = byteStarts[line - 1];
    const end = byteStarts[line] ?? bytes.length;
    // Oxlint uses UTF-8 offsets. Decode a single line when its line numbering matches the AST.
    const pos =
      start <= offset && offset < end
        ? starts[line - 1] + bytes.toString('utf8', start, offset).length
        : bytes.toString('utf8', 0, offset).length;
    return functions.findLast((fn) => fn.start <= pos && pos < fn.end);
  };
}

function parseSource(api, file, text) {
  return withSource(api, file, text, (source) => {
    const indexed = indexFunctions(source);
    const test = isTest(file);
    const clones = collectFingerprints(file, source, indexed, test);
    const functions = indexed.map(({ name, suite, start, end, line }) => ({
      name,
      suite,
      start,
      end,
      line,
    }));
    const enclosing = locateFunction(text, functions, source.getLineStarts());
    return { file, test, functions, clones, enclosing };
  });
}

export function parseFiles(files) {
  return withCompiler(
    (api) =>
      new Map(files.map((file) => [file, parseSource(api, file, readFileSync(file, 'utf8'))]))
  );
}

export function parse(file, text = readFileSync(file, 'utf8')) {
  return withCompiler((api) => parseSource(api, file, text));
}

// Preserve property keys, calls to external APIs, literals and operators.
// Alpha-rename simple parameter and local bindings in declaration order.
function canonical(body, params) {
  const locals = new Map();
  function declare(node) {
    if (
      (ts.isParameterDeclaration(node) || ts.isVariableDeclaration(node)) &&
      ts.isIdentifier(node.name)
    )
      locals.set(node.name.text, locals.size);
    node.forEachChild(declare);
  }
  params.forEach(declare);
  declare(body);
  const tokens = [];
  function walk(node) {
    // Preserve the type filter for heritage clauses and instantiation expressions.
    if (ts.isTypeNode(node) || ts.isExpressionWithTypeArguments(node)) return;
    const children = node.getChildren();
    if (children.length) {
      children.forEach(walk);
      return;
    }
    const text = node.getText();
    const parent = node.parent;
    const property =
      (ts.isPropertyAccessExpression(parent) || ts.isPropertyAssignment(parent)) &&
      parent.name === node;
    const local =
      ts.isIdentifier(node) &&
      locals.has(text) &&
      !property &&
      !ts.isShorthandPropertyAssignment(parent);
    // Keep the existing token boundaries for JSX closing tags and fragments.
    if (node.kind === ts.SyntaxKind.LessThanSlashToken) tokens.push('<', '/');
    else tokens.push(local ? locals.get(text) : text);
  }
  walk(body);
  return tokens;
}

function collectFingerprints(file, source, functions, test) {
  const results = [];
  for (const fn of functions) {
    const { node, line } = fn;
    const lines = source.getLineAndCharacterOfPosition(node.end).line + 2 - line;
    if (fn.suite || lines < limits.lines) continue;
    const tokens = canonical(node.body, node.parameters);
    if (tokens.length < limits.tokens) continue;
    results.push({
      file,
      line,
      name: fn.name,
      tokens: tokens.length,
      key: (test ? 'test:' : 'code:') + hash(JSON.stringify(tokens)),
    });
  }
  return results;
}

export function fingerprints({ clones }) {
  return clones;
}
