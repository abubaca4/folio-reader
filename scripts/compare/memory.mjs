import { configure } from '@zip.js/zip.js';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { WebWorker } from './adapter.mjs';
import { buildMemory, memoryVariants } from './memory-build.mjs';
import { fingerprint } from './output.mjs';

const volatileFields = new Set([
  'addedAt',
  'lastOpenedAt',
  'cacheGeneration',
  'parserVersion',
  'textEncodingUpdatedAt',
]);

async function summarizeAsset({ blob, ...record }) {
  const digest = createHash('sha256');
  for await (const chunk of blob.stream()) digest.update(chunk);
  return { ...record, size: blob.size, type: blob.type, sha256: digest.digest('hex') };
}

function sortByKey(records) {
  return [...records.keys()].sort().map((key) => records.get(key));
}

async function outputFingerprint(records, metadata) {
  const assets = [];
  for (const asset of sortByKey(records.assets)) assets.push(await summarizeAsset(asset));
  return fingerprint({
    metadata: Object.fromEntries(
      Object.entries(metadata).filter(([key]) => !volatileFields.has(key))
    ),
    chapters: [...records.chapters.values()].sort((a, b) => a.chapterIndex - b.chapterIndex),
    notes: sortByKey(records.notes),
    assets,
  });
}

function runSample(api, method) {
  return async ({ blob, fileName, relativePath, archiveInnerPath, fileSize = blob.size }) => {
    const parser = await api.parserRegistry.findOrLoadForFileName(fileName);
    if (!parser) throw new Error('No parser for ' + fileName);
    const records = api.createRecords();
    const pathHash = createHash('sha256').update(relativePath).digest('hex');
    const context = {
      blob,
      fileName,
      relativePath,
      pathHash,
      fileSize,
      ...(archiveInnerPath && { archiveInnerPath, zipCodepage: 'auto' }),
    };
    api.setRecords(records);
    try {
      const start = performance.now();
      const metadata = await parser[method](context);
      const ms = performance.now() - start;
      if (method === 'ingest' && records.metadata.get(pathHash) !== metadata) {
        throw new Error('Baseline parser did not retain its returned metadata');
      }
      return { ms, hash: await outputFingerprint(records, metadata) };
    } finally {
      api.setRecords(undefined);
    }
  };
}

export async function prepareMemory(variants = memoryVariants) {
  for (const variant of variants) {
    if (!memoryVariants.includes(variant)) throw new Error('Unknown parser variant ' + variant);
  }
  configure({ useWebWorkers: false });
  globalThis.Worker = WebWorker;
  const builds = await buildMemory(variants);
  return Object.fromEntries(
    await Promise.all(
      Object.entries(builds).map(async ([variant, { parserPath, artifacts }]) => {
        const api = await import(pathToFileURL(parserPath).href);
        const parse = runSample(api, variant === 'old' ? 'ingest' : 'parse');
        return [variant, Object.assign(parse, { artifacts })];
      })
    )
  );
}
