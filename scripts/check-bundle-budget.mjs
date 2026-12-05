import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { gzipSync } from 'node:zlib';

const ENTRY_RAW_LIMIT_BYTES = 300 * 1000;
const ENTRY_GZIP_LIMIT_BYTES = 100 * 1000;

const assetsDir = path.resolve(process.cwd(), 'dist', 'assets');
if (!existsSync(assetsDir)) {
  console.warn('[bundle-budget] dist/assets/ not found; skipping report.');
  process.exit(0);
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

console.log('\n[bundle-budget] Top JS chunks:');
for (const chunk of chunks.slice(0, 8)) {
  console.log(
    `  ${chunk.name.padEnd(40)} ${formatKb(chunk.rawBytes).padStart(10)} (gzip ${formatKb(chunk.gzipBytes).padStart(9)})`
  );
}

const entries = chunks.filter((c) => /^index-.*\.js$/.test(c.name));
if (entries.length === 0) {
  console.warn('[bundle-budget] WARNING: No startup entry chunk (dist/assets/index-*.js) found.');
} else {
  for (const entry of entries) {
    if (entry.rawBytes > ENTRY_RAW_LIMIT_BYTES || entry.gzipBytes > ENTRY_GZIP_LIMIT_BYTES) {
      console.warn(
        `[bundle-budget] WARNING: Startup chunk ${entry.name} (${formatKb(entry.rawBytes)} raw, ${formatKb(entry.gzipBytes)} gzip) exceeds startup budget (300 kB raw / 100 kB gzip)!`
      );
    } else {
      console.log(
        `[bundle-budget] Startup entry ${entry.name}: ${formatKb(entry.rawBytes)} raw, ${formatKb(entry.gzipBytes)} gzip (within 300 kB / 100 kB budget).`
      );
    }
  }
}
