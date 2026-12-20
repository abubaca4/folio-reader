import path from 'node:path';
import { pathToFileURL } from 'node:url';

export async function buildFolioBridge(bundle, tempDir) {
  const outFile = path.join(tempDir, 'folio-bridge.mjs');
  await bundle({
    stdin: {
      contents: `
        export { ingestFromOpfs } from './src/parsers/import/ingest';
        export { scanEpubChaptersForSearch } from './src/parsers/epub/search';
        export {
          getBookChapters,
          getBookFootnotes,
          clearFolioDBDataForTests,
        } from './src/storage/db';
        export { setPlatformFileStore } from './src/platform';
        export { computeSampledContentHash, normalizeFileName, normalizePathSuffix } from './src/sync/bookIdentity';
        export { formatSourceUri } from './src/storage/providers';
      `,
      resolveDir: process.cwd(),
      loader: 'ts',
    },
    bundle: true,
    platform: 'node',
    format: 'esm',
    outfile: outFile,
    alias: {
      '@': path.resolve('src'),
    },
    plugins: [
      {
        name: 'pdf-asset-urls',
        setup(build) {
          build.onResolve(
            { filter: /^pdfjs-dist\/.*\?url$/ },
            async ({ path: specifier, resolveDir, kind }) => {
              const asset = await build.resolve(specifier.slice(0, -4), { resolveDir, kind });
              if (asset.errors.length) return { errors: asset.errors };
              return { path: asset.path, namespace: 'pdf-asset-url' };
            }
          );
          build.onLoad({ filter: /.*/, namespace: 'pdf-asset-url' }, ({ path: file }) => ({
            contents: `export default ${JSON.stringify(pathToFileURL(file).href)};`,
          }));
        },
      },
    ],
    packages: 'bundle',
    logLevel: 'silent',
  });
  return import(pathToFileURL(outFile).href);
}
