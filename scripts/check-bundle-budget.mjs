import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { gzipSync } from 'node:zlib';

const ENTRY_RAW_LIMIT_BYTES = 300 * 1000;
const ENTRY_GZIP_LIMIT_BYTES = 100 * 1000;
const EAGER_CHUNK_LIMIT = 15;
const EAGER_RAW_LIMIT_BYTES = 425 * 1000;
const READER_RAW_LIMIT_BYTES = 105 * 1000;

const distDir = path.resolve(process.cwd(), 'dist');
const assetsDir = path.join(distDir, 'assets');
if (!existsSync(assetsDir)) {
  console.error('[bundle-budget] dist/assets/ not found.');
  process.exit(1);
}

const chunks = readdirSync(assetsDir)
  .filter((name) => name.endsWith('.js'))
  .map((name) => {
    const buf = readFileSync(path.join(assetsDir, name));
    return {
      name,
      rawBytes: buf.length,
      gzipBytes: gzipSync(buf).length,
    };
  })
  .sort((a, b) => b.rawBytes - a.rawBytes);

const formatKb = (bytes) => `${(bytes / 1000).toFixed(2)} kB`;

function fail(message) {
  console.error(`[bundle-budget] ${message}`);
  process.exitCode = 1;
}

function eagerScripts(html) {
  const scripts = new Map();
  for (const [tag, kind] of html.matchAll(/<(script|link)\b[^>]*>/g)) {
    const module = kind === 'script' && /\btype="module"/.test(tag);
    const preload = kind === 'link' && /\brel="modulepreload"/.test(tag);
    if (!module && !preload) continue;
    const name = tag.match(/\b(?:src|href)="\.\/assets\/([^"/]+\.js)"/)?.[1];
    if (name) scripts.set(name, scripts.get(name) || module);
  }
  return scripts;
}

function reportStartupGraph() {
  const htmlPath = path.join(distDir, 'index.html');
  if (!existsSync(htmlPath)) return fail('dist/index.html not found.');
  const scripts = eagerScripts(readFileSync(htmlPath, 'utf8'));
  const eager = chunks.filter(({ name }) => scripts.has(name));
  if (scripts.size > eager.length) {
    const missing = [...scripts.keys()].filter(
      (name) => !chunks.some((chunk) => chunk.name === name)
    );
    fail(`Missing startup scripts: ${missing.join(', ')}.`);
  }
  if (!eager.some(({ name }) => scripts.get(name) && /^index-.*\.js$/.test(name))) {
    fail('dist/index.html does not load a startup entry.');
  }
  const rawTotal = eager.reduce((sum, chunk) => sum + chunk.rawBytes, 0);
  console.log(`[bundle-budget] Eager JS: ${eager.length} chunks, ${formatKb(rawTotal)} raw.`);
  if (eager.length > EAGER_CHUNK_LIMIT || rawTotal > EAGER_RAW_LIMIT_BYTES) {
    fail(`Eager JS exceeds ${EAGER_CHUNK_LIMIT} chunks / ${formatKb(EAGER_RAW_LIMIT_BYTES)} raw.`);
  }
  const readers = chunks.filter(({ name }) => /^ReaderView-.*\.js$/.test(name));
  if (!readers.length) fail('No lazy ReaderView chunk found.');
  for (const reader of readers) {
    if (eager.includes(reader)) fail(`ReaderView is loaded at startup: ${reader.name}.`);
    if (reader.rawBytes > READER_RAW_LIMIT_BYTES) {
      fail(`ReaderView exceeds ${formatKb(READER_RAW_LIMIT_BYTES)} raw: ${reader.name}.`);
    }
    console.log(`[bundle-budget] ReaderView: ${formatKb(reader.rawBytes)} raw.`);
  }
}

function reportPrecache() {
  const swPath = path.join(distDir, 'sw.js');
  if (!existsSync(swPath)) return;
  const worker = readFileSync(swPath, 'utf8');
  const urls = new Set(
    Array.from(worker.matchAll(/"revision":(?:null|"[^"]+"),"url":"([^"]+)"/g), (match) => match[1])
  );
  if (!urls.size) return;
  const rawTotal = [...urls].reduce((sum, url) => sum + statSync(path.join(distDir, url)).size, 0);
  console.log(
    `[bundle-budget] Precache: ${urls.size} files, ${(rawTotal / 1024).toFixed(2)} KiB raw.`
  );
}

console.log('\n[bundle-budget] Top JS chunks:');
for (const chunk of chunks.slice(0, 8)) {
  console.log(
    `  ${chunk.name.padEnd(40)} ${formatKb(chunk.rawBytes).padStart(10)} (gzip ${formatKb(chunk.gzipBytes).padStart(9)})`
  );
}

const entries = chunks.filter((c) => /^index-.*\.js$/.test(c.name));
if (entries.length === 0) {
  fail('No startup entry chunk (dist/assets/index-*.js) found.');
} else {
  for (const entry of entries) {
    if (entry.rawBytes > ENTRY_RAW_LIMIT_BYTES || entry.gzipBytes > ENTRY_GZIP_LIMIT_BYTES) {
      fail(
        `Startup chunk ${entry.name} (${formatKb(entry.rawBytes)} raw, ${formatKb(entry.gzipBytes)} gzip) exceeds startup budget (300 kB raw / 100 kB gzip)!`
      );
    } else {
      console.log(
        `[bundle-budget] Startup entry ${entry.name}: ${formatKb(entry.rawBytes)} raw, ${formatKb(entry.gzipBytes)} gzip (within 300 kB / 100 kB budget).`
      );
    }
  }
}
reportStartupGraph();
reportPrecache();
