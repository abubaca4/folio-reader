import * as ts from 'typescript/ast';
import { withSource } from '../quality/compiler.mjs';

const isLiteral = (node) =>
  node?.kind === ts.SyntaxKind.StringLiteral ||
  node?.kind === ts.SyntaxKind.NoSubstitutionTemplateLiteral;

function visitTree(node, visit) {
  visit(node);
  node.forEachChild((child) => visitTree(child, visit));
}

function relativeAsset(node) {
  if (!node || !ts.isNewExpression(node) || node.expression.getText() !== 'URL') return;
  const [name, base] = node.arguments ?? [];
  if (isLiteral(name) && base?.getText() === 'import.meta.url') return name.text;
}

function workerAsset(node) {
  if (!ts.isNewExpression(node) || !['Worker', 'SharedWorker'].includes(node.expression.getText()))
    return;
  const [url] = node.arguments ?? [];
  const direct = relativeAsset(url);
  if (direct || !url || !ts.isNewExpression(url) || url.expression.getText() !== 'URL')
    return direct;
  // Vite can wrap the emitted asset URL in the original worker URL constructor.
  const [nested] = url.arguments ?? [];
  if (nested && ts.isPropertyAccessExpression(nested) && nested.name.text === 'href')
    return relativeAsset(nested.expression);
}

function pdfUrlBinding(node) {
  const value = node.initializer;
  if (!value || !ts.isPropertyAccessExpression(value) || value.name.text !== 'href') return;
  const asset = relativeAsset(value.expression);
  if (asset && /(?:^|\/)pdf\.min-[^/]+\.mjs$/.test(asset)) return asset;
}

function pdfWasmBase(node) {
  if (!ts.isPropertyAssignment(node) || node.name.text !== 'wasmUrl') return;
  const value = node.initializer;
  if (!ts.isPropertyAccessExpression(value) || value.name.text !== 'href') return;
  const url = value.expression;
  if (!ts.isNewExpression(url) || url.expression.getText() !== 'URL') return;
  const [name, page] = url.arguments ?? [];
  if (isLiteral(name) && page && ts.isIdentifier(page)) return name.text;
}

function serviceWorkerRegistration(node) {
  if (!ts.isNewExpression(node)) return;
  const [url, options] = node.arguments ?? [];
  if (!isLiteral(url) || !options || !ts.isObjectLiteralExpression(options)) return;
  // The generated Workbox constructor has scope and type options, even after minification.
  const settings = new Map(
    options.properties
      .filter(ts.isPropertyAssignment)
      .map(({ name, initializer }) => [name.text, initializer])
  );
  const type = settings.get('type');
  if (settings.has('scope') && isLiteral(type) && type.text === 'classic') return url.text;
}

function preloadTable(node) {
  const assets = [];
  // Vite puts the lazy preload URL table inside the generated __vite__mapDeps initializer.
  visitTree(node, (child) => {
    if (!ts.isArrayLiteralExpression(child)) return;
    for (const element of child.elements) {
      if (!isLiteral(element)) throw Error('Unexpected nonliteral Vite preload dependency');
      assets.push(element.text);
    }
  });
  if (!assets.length) throw Error('Missing Vite preload URL table');
  return assets;
}

function computedImport(file, argument, bindings) {
  const expression = argument?.getText();
  if (bindings.has(expression)) return [bindings.get(expression)];
  // zip.js supports caller-supplied codec URLs. Folio supplies none and disables its workers.
  if (/\/zip(?:\.js|Reader)-[^/]+\.js$/.test(file) && argument?.kind === ts.SyntaxKind.Identifier)
    return [];
  // PDF.js can reuse its configured worker as a main-thread fallback. The emitted
  // workerSrc URL is checked with the other import.meta.url assets.
  if (/\/pdf\.min-[^/]+\.mjs$/.test(file) && expression === 'this.workerSrc') return [];
  // The worker appends its fallback filenames to the application's wasmUrl.
  if (/\/pdf\.worker\.min-[^/]+\.mjs$/.test(file) && expression?.includes('this._noWasmFilename'))
    return [];
  throw Error(`${file}: cannot verify dynamic import ${expression}`);
}

function collectReferences(source, file) {
  const references = { imports: [], preloads: [], assets: [], workers: [], registrations: [] };
  const pdfBindings = new Map();
  const wasmBases = new Set();
  const computed = [];
  visitTree(source, (node) => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      if (node.moduleSpecifier) references.imports.push(node.moduleSpecifier.text);
    }
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      const [argument] = node.arguments;
      if (isLiteral(argument)) references.imports.push(argument.text);
      else computed.push(argument);
    }
    if (ts.isVariableDeclaration(node)) {
      if (node.name.getText() === '__vite__mapDeps')
        references.preloads.push(...preloadTable(node));
      const binding = pdfUrlBinding(node);
      if (binding) pdfBindings.set(node.name.getText(), binding);
    }
    const asset = relativeAsset(node);
    if (asset) references.assets.push(asset);
    const worker = workerAsset(node);
    if (worker) references.workers.push(worker);
    const base = pdfWasmBase(node);
    if (base !== undefined) wasmBases.add(base);
    const registration = serviceWorkerRegistration(node);
    if (registration !== undefined) references.registrations.push(registration);
  });
  for (const argument of computed)
    references.assets.push(...computedImport(file, argument, pdfBindings));
  if (pdfBindings.size) {
    if (wasmBases.size !== 1) throw Error(`${file}: expected one page-relative PDF wasmUrl`);
    [references.pdfWasmBase] = wasmBases;
  }
  return references;
}

export function moduleReferences(api, file, content) {
  return withSource(api, file, content, (source) => collectReferences(source, file));
}
