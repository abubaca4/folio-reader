import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { withCompiler } from './quality/compiler.mjs';
import { moduleReferences } from './verify/moduleReferences.mjs';

const mount = new URL('https://folio.invalid/deploy/reader/');
const modulePath = /\.m?js$/;
const stylesheet = /\.css$/;
const preloadPath = /\.(?:m?js|css)$/;
const inWorker = /(?:^|\/)sw\.js$|\.worker(?:\.min)?-[^/]+\.m?js$/;
const parserWorker = /(?:^|\/)parser\.worker-[^/]+\.js$/;
const relativeSpecifier = /^\.\.?\//;

function localUrl(url, from) {
  const resolved = new URL(url, new URL(from, mount));
  if (!resolved.href.startsWith(mount.href)) throw Error(`${from}: nonlocal path ${url}`);
  return resolved;
}

const filePath = (url) => decodeURIComponent(url.pathname.slice(mount.pathname.length));
const htmlPath = (url) => filePath(localUrl(url, 'index.html'));

function requireFile(files, from, url, file, extension) {
  if ((extension && !extension.test(file)) || !files.has(file)) {
    throw Error(`${from}: unresolved path ${url} (expected ${file})`);
  }
  return file;
}

function parseMap(source, files) {
  const { imports, ...other } = JSON.parse(source);
  if (
    !imports ||
    typeof imports !== 'object' ||
    Array.isArray(imports) ||
    Object.keys(other).length
  )
    throw Error('index.html: expected a flat Vite import map');
  const map = new Map();
  for (const [key, value] of Object.entries(imports)) {
    const from = `import map entry ${key}`;
    if (!relativeSpecifier.test(key) || typeof value !== 'string' || !relativeSpecifier.test(value))
      throw Error(`${from}: expected relative paths`);
    const alias = localUrl(key, 'index.html');
    const target = requireFile(
      files,
      from,
      value,
      htmlPath(value),
      stylesheet.test(alias.pathname) ? stylesheet : modulePath
    );
    if (inWorker.test(target))
      throw Error(`${from}: worker path ${value} cannot use the document import map`);
    map.set(alias.href, target);
  }
  if (!map.size) throw Error('index.html: empty import map');
  return map;
}

function* htmlTags(html) {
  for (const [, script, body, link] of html.matchAll(
    /<!--[\s\S]*?-->|<script\b([^>]*)>([\s\S]*?)<\/script>|<link\b([^>]*)>/gi
  )) {
    const attributes = script ?? link;
    if (attributes === undefined) continue;
    const attr = (name) =>
      attributes
        .match(new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i'))
        ?.slice(1)
        .find((value) => value !== undefined);
    const isScript = script !== undefined;
    yield {
      body,
      type: attr(isScript ? 'type' : 'rel')?.toLowerCase(),
      url: attr(isScript ? 'src' : 'href'),
    };
  }
}

function htmlAssets(html, files) {
  let map;
  let hasModule = false;
  const entrypoints = [];
  for (const { body, type, url } of htmlTags(html)) {
    if (type === 'importmap') {
      if (map || entrypoints.length)
        throw Error('index.html: expected one import map before the modules');
      if (url !== undefined) throw Error('index.html: expected an inline import map');
      map = parseMap(body, files);
      continue;
    }
    if (!['module', 'modulepreload', 'stylesheet'].includes(type)) continue;
    if (type !== 'stylesheet' && !map)
      throw Error('index.html: missing import map before the modules');
    if (!url || !relativeSpecifier.test(url))
      throw Error(`index.html: expected a relative ${type} URL`);
    const file = requireFile(
      files,
      'index.html',
      url,
      htmlPath(url),
      type === 'stylesheet' ? stylesheet : modulePath
    );
    if (type !== 'stylesheet') entrypoints.push(file);
    if (type === 'module') hasModule = true;
  }
  if (!hasModule) throw Error('index.html: missing module entry');
  return { map, entrypoints };
}

function importedFile(files, map, from, url, extension) {
  if (!relativeSpecifier.test(url)) throw Error(`${from}: unresolved module specifier ${url}`);
  const resolved = localUrl(url, from);
  return requireFile(files, from, url, map?.get(resolved.href) ?? filePath(resolved), extension);
}

function verifyPdfWasm(files, from, base) {
  if (base === undefined) return;
  if (!relativeSpecifier.test(base) || !base.endsWith('/') || /[?#]/.test(base))
    throw Error(`${from}: invalid page-relative PDF wasmUrl ${base}`);
  const decoders = [
    'jbig2.wasm',
    'jbig2_nowasm_fallback.js',
    'openjpeg.wasm',
    'openjpeg_nowasm_fallback.js',
    'qcms_bg.wasm',
  ];
  for (const decoder of decoders) {
    const url = base + decoder;
    requireFile(files, from, url, htmlPath(url));
  }
}

function verifyServiceWorker(files, registrations) {
  requireFile(files, 'service worker', './sw.js', 'sw.js', modulePath);
  if (!registrations.size) throw Error('Missing emitted service worker registration');
  for (const url of registrations) {
    if (htmlPath(url) !== 'sw.js') throw Error(`Invalid service worker registration URL ${url}`);
  }
}

function verifyParserWorkerCycles(files, roots, references) {
  const checked = new Set();
  const active = new Set();
  function verify(file) {
    if (active.has(file)) throw Error(`${file}: circular imports in the parser worker graph`);
    if (checked.has(file)) return;
    active.add(file);
    for (const url of references.get(file).imports) {
      verify(importedFile(files, undefined, file, url, modulePath));
    }
    active.delete(file);
    checked.add(file);
  }
  for (const root of roots.filter((file) => parserWorker.test(file))) verify(root);
}

function verifyGraphs(api, directory, files, { map, entrypoints }) {
  const checked = { document: new Set(), worker: new Set() };
  const workerRoots = [];
  const references = new Map();
  const registrations = new Set();
  function verify(file, context) {
    if (checked[context].has(file)) return;
    checked[context].add(file);
    const aliases = context === 'document' ? map : undefined;
    if (!references.has(file)) {
      const content = readFileSync(path.join(directory, file), 'utf8');
      references.set(file, moduleReferences(api, file, content));
    }
    const {
      imports,
      preloads,
      assets,
      workers,
      pdfWasmBase,
      registrations: registered,
    } = references.get(file);
    for (const url of registered) registrations.add(url);
    verifyPdfWasm(files, file, pdfWasmBase);
    const workerFiles = new Set(
      workers.map((url) => requireFile(files, file, url, filePath(localUrl(url, file)), modulePath))
    );
    workerRoots.push(...workerFiles);
    for (const url of imports) verify(importedFile(files, aliases, file, url, modulePath), context);
    for (const url of preloads) importedFile(files, aliases, file, url, preloadPath);
    for (const url of assets) {
      const asset = requireFile(files, file, url, filePath(localUrl(url, file)));
      if (!modulePath.test(asset) || workerFiles.has(asset)) continue;
      if (inWorker.test(asset)) workerRoots.push(asset);
      else verify(asset, context);
    }
  }

  for (const file of [...entrypoints, ...map.values()]) {
    if (modulePath.test(file) && !inWorker.test(file)) verify(file, 'document');
  }
  verifyServiceWorker(files, registrations);
  for (const file of files) {
    if (modulePath.test(file) && (inWorker.test(file) || !checked.document.has(file)))
      workerRoots.push(file);
  }
  // Follow worker dependencies even when a chunk was also visited in the document graph.
  for (const file of workerRoots) verify(file, 'worker');
  verifyParserWorkerCycles(files, workerRoots, references);
}

const directory = path.resolve(process.argv[2] ?? 'dist');
try {
  const files = new Set(
    readdirSync(directory, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) =>
        path.relative(directory, path.join(entry.parentPath, entry.name)).replaceAll(path.sep, '/')
      )
  );
  const html = readFileSync(path.join(directory, 'index.html'), 'utf8');
  const roots = htmlAssets(html, files);
  withCompiler((api) => verifyGraphs(api, directory, files, roots));
  console.log(
    `[module-paths] Validated import map and module graphs (${roots.map.size} mappings).`
  );
} catch (error) {
  console.error(`[module-paths] ${error.message}`);
  process.exitCode = 1;
}
