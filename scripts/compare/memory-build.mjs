import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build, transform } from 'esbuild';
import { minify } from 'terser';
import { assetPlugin, bundleDjvuWorker, prepareOutput } from './adapter.mjs';
import { sha256 } from './output.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const recordsFile = fileURLToPath(new URL('./memory-records.mjs', import.meta.url));
const target = ['es2020', 'chrome108', 'edge108', 'firefox113', 'safari16.4'];
// Terser's single-use reduction requires reduce_vars. Disabling it in the
// off variant also suppresses other variable optimizations.
const terserSettings = {
  off: { inline: false, reduce_vars: false, reduce_funcs: false },
  single: { inline: false, reduce_vars: true, reduce_funcs: true },
  short: { inline: 1, reduce_vars: true, reduce_funcs: true },
  inline: { inline: 3, reduce_vars: true, reduce_funcs: true },
};
export const memoryVariants = ['old', 'current', ...Object.keys(terserSettings)];

const replaceStorage = {
  name: 'memory-records',
  setup(builder) {
    builder.onResolve({ filter: /^@\/(?:storage\/db|platform)$/ }, () => ({
      path: recordsFile,
    }));
  },
};

async function bundleRaw(dir, treeOutput) {
  const workerPath = path.join(treeOutput, 'djvu.mjs');
  const options = {
    bundle: true,
    write: false,
    platform: 'node',
    target,
    format: 'esm',
    packages: 'external',
    alias: { '@': path.join(dir, 'src') },
    plugins: [replaceStorage, assetPlugin(workerPath)],
    drop: ['debugger'],
  };
  const [main, worker] = await Promise.all([
    build({
      ...options,
      stdin: {
        resolveDir: dir,
        loader: 'ts',
        contents: [
          'export { parserRegistry } from "@/parsers/registry";',
          'export { createRecords, setRecords } from ' + JSON.stringify(recordsFile) + ';',
        ].join('\n'),
      },
      outfile: path.join(treeOutput, 'parser.mjs'),
    }),
    bundleDjvuWorker(
      dir,
      // The Node adapter reads the local WASM file before receiving messages.
      { ...options, supported: { 'top-level-await': true } },
      workerPath
    ),
  ]);
  const parserCode = main.outputFiles[0].text;
  const workerCode = worker.outputFiles[0].text;
  await Promise.all([
    writeFile(path.join(treeOutput, 'parser-raw.mjs'), parserCode),
    writeFile(path.join(treeOutput, 'djvu-raw.mjs'), workerCode),
  ]);
  return { workerPath, parserCode, workerCode };
}

async function optimize(code, variant) {
  if (variant === 'old' || variant === 'current') {
    return (
      await transform(code, {
        target,
        minify: true,
        format: 'esm',
        supported: { 'top-level-await': true },
      })
    ).code;
  }
  const compress = terserSettings[variant];
  return (await minify(code, { module: true, ecma: 2020, compress })).code;
}

async function emitVariant(raw, output, variant) {
  const workerPath = path.join(output, variant + '-djvu.mjs');
  const parserPath = path.join(output, variant + '.mjs');
  const workerUrl = pathToFileURL(raw.workerPath).href;
  const parserSource = raw.parserCode.replaceAll(workerUrl, pathToFileURL(workerPath).href);
  const [parserCode, workerCode] = await Promise.all([
    optimize(parserSource, variant),
    optimize(raw.workerCode, variant),
  ]);
  await Promise.all([writeFile(parserPath, parserCode), writeFile(workerPath, workerCode)]);
  const artifacts = {
    parserSha256: sha256(parserCode),
    normalizedParserSha256: sha256(
      parserCode.replaceAll(pathToFileURL(workerPath).href, 'djvu.mjs')
    ),
    djvuSha256: sha256(workerCode),
  };
  return [variant, { parserPath, artifacts }];
}

export async function buildMemory(variants) {
  const { output, oldTree } = await prepareOutput('parser-memory-');
  const trees = new Map();
  for (const variant of variants) {
    const tree = variant === 'old' ? 'old' : 'current';
    if (trees.has(tree)) continue;
    const treeOutput = path.join(output, tree);
    await mkdir(treeOutput);
    trees.set(tree, await bundleRaw(tree === 'old' ? oldTree : root, treeOutput));
  }
  return Object.fromEntries(
    await Promise.all(
      variants.map((variant) =>
        emitVariant(trees.get(variant === 'old' ? 'old' : 'current'), output, variant)
      )
    )
  );
}
