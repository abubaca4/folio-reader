import { BlobReader, configure as configureZip, ZipReader } from '@zip.js/zip.js';
import fs from 'node:fs';
import path from 'node:path';
import {
  collapseUnderscores,
  isIndexableFile,
  sanitizeAlReaderName,
  stripArchiveExtensionForFb2,
} from './fileNames.mjs';

/**
 * Scan `--books-dir` recursively and inspect `.zip` / `.fb2.zip` central directories
 * so transliterated inner `.fb2` entries match directly to their outer archive files.
 */
export async function indexBooksDirectory(booksDir) {
  const absRoot = path.resolve(booksDir);
  if (!fs.existsSync(absRoot)) {
    throw new Error(`Books directory does not exist: ${absRoot}`);
  }

  configureZip({ useWebWorkers: false });

  const candidates = [];
  const walkQueue = [absRoot];
  while (walkQueue.length > 0) {
    const dir = walkQueue.shift();
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const ent of entries) {
      const fullPath = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        walkQueue.push(fullPath);
      } else if (ent.isFile() && isIndexableFile(ent.name)) {
        const st = fs.statSync(fullPath);
        const relPosix = path.relative(absRoot, fullPath).replace(/\\/g, '/');
        candidates.push({
          fullPath,
          relPosix,
          fileName: ent.name,
          fileSize: st.size,
          innerEntries: [],
        });
      }
    }
  }

  const byRelPathLower = new Map();
  const bySanitizedExact = new Map();
  const bySanitizedCollapsed = new Map();

  const addMapping = (map, key, item) => {
    if (!key) return;
    let list = map.get(key);
    if (!list) {
      list = [];
      map.set(key, list);
    }
    list.push(item);
  };

  for (const item of candidates) {
    byRelPathLower.set(item.relPosix.toLowerCase(), item);
    const outerSan = sanitizeAlReaderName(item.fileName);
    addMapping(bySanitizedExact, outerSan, {
      ...item,
      matchSize: item.fileSize,
      archiveInnerPath: undefined,
    });
    addMapping(bySanitizedCollapsed, collapseUnderscores(outerSan), {
      ...item,
      matchSize: item.fileSize,
      archiveInnerPath: undefined,
    });

    const strippedFb2 = stripArchiveExtensionForFb2(item.fileName);
    if (strippedFb2) {
      const strippedSan = sanitizeAlReaderName(strippedFb2);
      addMapping(bySanitizedExact, strippedSan, {
        ...item,
        matchSize: item.fileSize,
        archiveInnerPath: undefined,
      });
      addMapping(bySanitizedCollapsed, collapseUnderscores(strippedSan), {
        ...item,
        matchSize: item.fileSize,
        archiveInnerPath: undefined,
      });
    }

    const low = item.fileName.toLowerCase();
    if (low.endsWith('.zip')) {
      try {
        const blob = await fs.openAsBlob(item.fullPath);
        const reader = new ZipReader(new BlobReader(blob));
        const zipEntries = await reader.getEntries();
        await reader.close();

        const bookInnerEntries = zipEntries.filter(
          (ze) => !ze.directory && /\.(fb2|epub)$/i.test(ze.filename)
        );
        const isMultiBook = bookInnerEntries.length > 1;

        for (const ze of bookInnerEntries) {
          const innerBase = path.posix.basename(ze.filename.replace(/\\/g, '/'));
          const innerSan = sanitizeAlReaderName(innerBase);
          const mapped = {
            ...item,
            matchSize: ze.uncompressedSize,
            archiveInnerPath: isMultiBook ? ze.filename : undefined,
          };
          item.innerEntries.push({
            filename: ze.filename,
            uncompressedSize: ze.uncompressedSize,
          });
          addMapping(bySanitizedExact, innerSan, mapped);
          addMapping(bySanitizedCollapsed, collapseUnderscores(innerSan), mapped);
        }
      } catch {
        // Skip corrupt ZIP central directory without aborting migration.
      }
    }
  }

  return { absRoot, candidates, byRelPathLower, bySanitizedExact, bySanitizedCollapsed };
}
