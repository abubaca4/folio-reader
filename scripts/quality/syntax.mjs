import ts from '@typescript/typescript6';
import { readFileSync } from 'node:fs';
import { hash, isTest, limits } from './config.mjs';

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
    ts.forEachChild(node, (child) => visit(child, scope));
  }
  visit(source, '');
  return functions;
}

export function parse(file, text = readFileSync(file, 'utf8')) {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  if (source.parseDiagnostics.length)
    throw Error(file + ': ' + source.parseDiagnostics[0].messageText);
  const functions = indexFunctions(source);
  const bytes = Buffer.from(text);
  const starts = [0];
  for (let i = 0; i < bytes.length; i++) if (bytes[i] === 10) starts.push(i + 1);
  function enclosing({ offset, line }) {
    const pos =
      source.getLineStarts()[line - 1] + bytes.toString('utf8', starts[line - 1], offset).length;
    return functions.findLast((fn) => fn.start <= pos && pos < fn.end);
  }
  return { file, source, functions, enclosing, test: isTest(file) };
}

// Preserve property keys, calls to external APIs, literals and operators.
// Alpha-rename simple parameter and local bindings in declaration order.
function canonical(body, params) {
  const locals = new Map();
  function declare(node) {
    if ((ts.isParameter(node) || ts.isVariableDeclaration(node)) && ts.isIdentifier(node.name))
      locals.set(node.name.text, locals.size);
    ts.forEachChild(node, declare);
  }
  params.forEach(declare);
  declare(body);
  const tokens = [];
  function walk(node) {
    if (ts.isTypeNode(node)) return;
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
    tokens.push(local ? locals.get(text) : text);
  }
  walk(body);
  return tokens;
}

export function fingerprints({ file, source, functions, test }) {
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
