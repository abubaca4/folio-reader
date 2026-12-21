import { IDBFactory } from 'fake-indexeddb';
import { configure } from '@zip.js/zip.js';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Worker as NodeWorker } from 'node:worker_threads';
import { build } from 'esbuild';
import { checkMaroderov } from './adapter-maroderov.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const require = createRequire(import.meta.url);
const oldRevision = 'bb8a159';

export function assetPlugin(djvuWorker) {
  return {
    name: 'node-parser-assets',
    setup(builder) {
      builder.onResolve({ filter: /\?url$/ }, ({ path: name }) => ({
        path: name.startsWith('pdfjs-dist/')
          ? require.resolve(name.slice(0, -4))
          : path.join(root, 'node_modules/djvu-rs/scalar/djvu_rs_bg.wasm'),
        namespace: 'node-parser-asset',
      }));
      builder.onLoad({ filter: /.*/, namespace: 'node-parser-asset' }, ({ path: file }) => ({
        contents: file.endsWith('.wasm')
          ? 'import { readFile } from "node:fs/promises"; export default await readFile(' +
            JSON.stringify(file) +
            ');'
          : 'export default ' + JSON.stringify(pathToFileURL(file).href),
      }));
      builder.onResolve({ filter: /^djvu-rs$/ }, () => ({
        path: pathToFileURL(path.join(root, 'node_modules/djvu-rs/scalar/djvu_rs.js')).href,
        external: true,
      }));
      builder.onLoad(
        { filter: /[\\/](?:djvuParser|djvuWorkerClient)\.ts$/ },
        async ({ path: file }) => ({
          loader: 'ts',
          contents: (await readFile(file, 'utf8')).replace(
            /new URL\(['"][^'"]*\/djvu\.worker\.ts['"], import\.meta\.url\)/g,
            'new URL(' + JSON.stringify(pathToFileURL(djvuWorker).href) + ')'
          ),
        })
      );
    },
  };
}

export function bundleDjvuWorker(dir, options, outfile) {
  return build({
    ...options,
    entryPoints: [path.join(dir, 'src/workers/djvu.worker.ts')],
    outfile,
    banner: {
      js: [
        'import { parentPort } from "node:worker_threads";',
        'globalThis.self = { postMessage: (message, transfer) => parentPort.postMessage(message, transfer) };',
      ].join('\n'),
    },
    footer: { js: 'parentPort.on("message", (data) => self.onmessage({ data }));' },
  });
}

async function bundleTree(dir, side, output) {
  const old = side === 'old';
  const outfile = path.join(output, side + '.mjs');
  const worker = path.join(output, side + '-djvu.mjs');
  const options = {
    bundle: true,
    platform: 'node',
    target: 'node26',
    format: 'esm',
    packages: 'external',
    alias: { '@': path.join(dir, 'src') },
    plugins: [assetPlugin(worker)],
  };
  await Promise.all([
    bundleDjvuWorker(dir, options, worker),
    build({
      ...options,
      stdin: {
        resolveDir: dir,
        loader: 'ts',
        contents: [
          'export { ingestFromOpfs } from "' +
            (old ? '@/parsers/ingestService' : '@/parsers/import/ingest') +
            '";',
          'export { loadEpubChapter } from "' +
            (old ? '@/parsers/epubParser' : '@/parsers/epub/chapter') +
            '";',
          'export { inspectZipArchive, extractZipEntryBlob } from "' +
            (old ? '@/parsers/zipArchive' : '@/parsers/archive/zipArchive') +
            '";',
          'export { getFolioDB, getAsset, getBookChapters, getBookFootnotes, getBookMetadata, resetFolioDBForTests } from "@/storage/db";',
          'export { parserRegistry } from "@/parsers/registry";',
          old
            ? 'export { PARSER_VERSION as fb2Version } from "@/parsers/registry";'
            : [
                'import { parserVersion } from "@/parsers/core/parserVersion"; export const fb2Version = parserVersion("fb2");',
                'export { createXmlDecoder } from "@/parsers/xml/encoding";',
                'export { decodeEntities } from "@/parsers/xml/entities";',
              ].join('\n'),
        ].join('\n'),
      },
      outfile,
    }),
  ]);
  return outfile;
}

export async function prepareOutput(prefix) {
  const results = path.join(root, 'test-results');
  await mkdir(results, { recursive: true });
  const output = await mkdtemp(path.join(results, prefix));
  const oldTree = path.join(output, 'baseline');
  await mkdir(oldTree);
  const archive = path.join(output, 'baseline.tar');
  execFileSync('git', ['archive', '--output=' + archive, oldRevision, 'src'], { cwd: root });
  execFileSync('tar', ['-xf', archive, '-C', oldTree], { cwd: root });
  return { output, oldTree };
}

export async function prepare() {
  const { output, oldTree } = await prepareOutput('parser-comparison-');
  const [old, current] = await Promise.all([
    bundleTree(oldTree, 'old', output),
    bundleTree(root, 'new', output),
  ]);
  return { old, new: current };
}

export class WebWorker {
  constructor(url, options) {
    this.worker = new NodeWorker(url, { name: options?.name });
    this.worker.on('message', (data) => this.onmessage?.({ data }));
    this.worker.on('messageerror', (error) => this.onmessageerror?.(error));
    this.worker.on('error', (error) => this.onerror?.(error));
  }

  postMessage(message, transfer) {
    this.worker.postMessage(message, transfer);
  }

  terminate() {
    void this.worker.terminate();
  }
}

const supported = /\.(?:fb2|epub|txt|docx|doc|rtf|pdf|djvu|djv|zip)$/i;
const volatileFields = new Set([
  'addedAt',
  'lastOpenedAt',
  'cacheGeneration',
  'parserVersion',
  'opfsKey',
  'textEncodingUpdatedAt',
]);

function withoutFields(record, fields) {
  return Object.fromEntries(Object.entries(record).filter(([key]) => !fields.has(key)));
}

async function collectAssets(api, pathHash) {
  const db = await api.getFolioDB();
  const keys = await db.getAllKeysFromIndex('assets', 'by-pathHash', pathHash);
  const assets = [];
  for (const [, assetId] of keys) {
    const { mimeType, blob } = await api.getAsset(pathHash, assetId);
    const digest = createHash('sha256');
    for await (const chunk of blob.stream()) digest.update(chunk);
    assets.push({ assetId, mimeType, size: blob.size, sha256: digest.digest('hex') });
  }
  return assets;
}

function errorRecord(error) {
  return {
    name: error?.name ?? 'Error',
    message: error?.message ?? String(error),
    ...(error?.code === undefined ? {} : { code: error.code }),
  };
}

async function loadLazyChapters(api, metadata, store, elapsed) {
  const lazyErrors = [];
  for (let index = 0; index < metadata.chapterCount; index++) {
    const start = performance.now();
    try {
      await api.loadEpubChapter(metadata, index, store);
    } catch (error) {
      lazyErrors.push({ index, error: errorRecord(error) });
    } finally {
      elapsed.lazyMs += performance.now() - start;
    }
  }
  return lazyErrors;
}

async function collectContent(api, pathHash) {
  const [chapters, notes, assets] = await Promise.all([
    api.getBookChapters(pathHash),
    api.getBookFootnotes(pathHash),
    collectAssets(api, pathHash),
  ]);
  return { chapters, notes, assets };
}

async function collectBook(api, metadata, store, elapsed) {
  const { pathHash } = metadata;
  const persisted = await api.getBookMetadata(pathHash);
  const eager = metadata.format === 'epub' ? await collectContent(api, pathHash) : undefined;
  const lazyErrors = eager ? await loadLazyChapters(api, metadata, store, elapsed) : [];
  const content = await collectContent(api, pathHash);
  return {
    path: metadata.relativePath,
    status: 'ok',
    metadata: withoutFields(metadata, volatileFields),
    persistedMetadata: persisted ? withoutFields(persisted, volatileFields) : null,
    ...content,
    ...(eager ? { eager } : {}),
    ...(lazyErrors.length ? { lazyErrors } : {}),
  };
}

function sourceStore(bytes) {
  const source = new Blob([bytes]);
  const files = new Map([['source', source]]);
  return {
    source,
    async getFile(key) {
      return files.get(key) ?? null;
    },
    async getSize(key) {
      return files.get(key)?.size ?? 0;
    },
    async exists(key) {
      return files.has(key);
    },
    async listKeys() {
      return [...files.keys()];
    },
    async deleteFile(key) {
      files.delete(key);
    },
    async writeBytes(key, data) {
      files.set(key, new Blob([data]));
    },
    async writeFromStream(key, stream) {
      const blob = await new Response(stream).blob();
      files.set(key, blob);
      return blob.size;
    },
  };
}

async function ingest(api, req, store, elapsed) {
  const start = performance.now();
  try {
    return { result: await api.ingestFromOpfs(req, store) };
  } catch (error) {
    return { error: errorRecord(error) };
  } finally {
    elapsed.ms += performance.now() - start;
  }
}

async function collectFile(api, relativePath, store, elapsed) {
  const fileName = path.posix.basename(relativePath);
  const req = { opfsKey: 'source', fileName, relativePath };
  const first = await ingest(api, req, store, elapsed);
  if (first.error) {
    const entries = fileName.toLowerCase().endsWith('.zip')
      ? await api.inspectZipArchive(store.source, 'auto').catch(() => [])
      : [];
    const entry = entries[0];
    const memberPath = entry ? relativePath + '::' + entry.decodedPath : relativePath;
    return {
      status: 'error',
      members: [{ path: memberPath, status: 'error', error: first.error }],
      error: first.error,
      ...(entries.length ? { entries } : {}),
    };
  }

  const firstResult = first.result;
  const members = [];
  if (firstResult.kind === 'book') {
    members.push(await collectBook(api, firstResult.metadata, store, elapsed));
    return { status: 'ok', members };
  }

  for (const entry of firstResult.entries) {
    const entryIndex = entry.entryIndex;
    const member = await ingest(api, { ...req, archiveEntryIndex: entryIndex }, store, elapsed);
    const output = member.error
      ? { path: relativePath + '::' + entry.decodedPath, status: 'error', error: member.error }
      : await collectBook(api, member.result.metadata, store, elapsed);
    members.push({ entryIndex, ...output });
  }
  return { status: 'ok', entries: firstResult.entries, members };
}

function timeParserMethod(parser, method, timer) {
  const original = parser[method];
  parser[method] = async function timedParserMethod(...args) {
    const start = performance.now();
    try {
      return await original.apply(this, args);
    } finally {
      timer.parserMs += performance.now() - start;
    }
  };
}

function installParserTimer(registry, method) {
  const timer = { parserMs: 0 };
  const wrapped = new WeakSet();
  const register = registry.register.bind(registry);
  registry.register = (parser) => {
    if (!wrapped.has(parser)) {
      timeParserMethod(parser, method, timer);
      wrapped.add(parser);
    }
    register(parser);
  };
  return timer;
}

export async function load(paths) {
  await import('fake-indexeddb/auto');
  configure({ useWebWorkers: false });
  globalThis.Worker = WebWorker;
  const [old, current] = await Promise.all([
    import(pathToFileURL(paths.old).href),
    import(pathToFileURL(paths.new).href),
  ]);
  const trees = { old, new: current };
  const timers = {
    old: installParserTimer(old.parserRegistry, 'ingest'),
    new: installParserTimer(current.parserRegistry, 'parse'),
  };
  return async (side, relativePath, bytes) => {
    const elapsed = { ms: 0, parserMs: 0, lazyMs: 0 };
    if (!supported.test(relativePath))
      return { ...elapsed, output: { status: 'unsupported', members: [] } };
    const api = trees[side];
    const timer = timers[side];
    timer.parserMs = 0;
    globalThis.indexedDB = new IDBFactory();
    try {
      const store = sourceStore(bytes);
      const output = await collectFile(api, relativePath, store, elapsed);
      elapsed.parserMs = timer.parserMs;
      if (
        output.status === 'ok' &&
        output.members.some((member) => member.status === 'ok') &&
        !(elapsed.parserMs > 0)
      ) {
        throw new Error(`Parser timing missing for ${side} ${relativePath}`);
      }
      const failedChecks = await checkMaroderov(api, current, relativePath, store.source, output);
      if (failedChecks.length) output.failedChecks = failedChecks;
      return { ...elapsed, output };
    } finally {
      api.resetFolioDBForTests();
    }
  };
}
