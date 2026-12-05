#!/usr/bin/env node
/**
 * Standalone AlReader -> Folio Reader (`.cloudreader/`) Migration Tool
 *
 * Reads AlReader sync positions (`sync/`), bookmarks (`favorAR.db`), and optional catalog hints
 * (`catalogAR.db`), matches them to actual book files in `--books-dir`, parses each matched book
 * with Folio Reader's real FB2/EPUB parsers, maps AlReader character offsets to resilient Folio
 * Reader `ReadingAnchor`s, and emits `.cloudreader/` files into `--out-dir`.
 *
 * Usage:
 *   node scripts/import-alreader.mjs --alreader-dir ./alreader-import --books-dir "F:\Разное\BOOKS" --out-dir ./alreader-export
 *   node scripts/import-alreader.mjs --verify-samples
 *   node scripts/import-alreader.mjs --dry-run
 */

import 'fake-indexeddb/auto';
import * as esbuild from 'esbuild';
import { BlobReader, configure as configureZip, ZipReader } from '@zip.js/zip.js';
import { Window } from 'happy-dom';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import zlib from 'node:zlib';

const SUPPORTED_BOOK_EXTENSIONS = ['.fb2.zip', '.fb2', '.epub', '.zip'];
const STUB_BOOK_EXTENSIONS = ['.txt', '.docx', '.log', '.rtf', '.mobi', '.doc'];

const VERIFY_SAMPLE_SPECS = [
  {
    label: 'Reference #1 — LEE JUNGMIN EPUB',
    matchSub: 'LEE JUNGMIN - Хвала Орку!',
    expectedChapterTitle: 'Том 1 Глава 101 Как стать магом (Часть 1)',
    expectedAlPos: 1300822,
    expectedPercent: '43.2%',
  },
  {
    label: 'Reference #2 — Безымянный раб 10 FB2.ZIP',
    matchSub: '10_Великие_Спящие_Эпилог_2_Безымянный_раб_10',
    expectedChapterTitle: 'Глоссарий',
    expectedAlPos: 1332306,
    expectedPercent: '92.55%',
  },
  {
    label: 'Reference #3 — 2. Воплощение FB2',
    matchSub: '2. Воплощение.fb2',
    expectedChapterTitle: 'Глава 13',
    expectedAlPos: 267101,
    expectedPercent: '43.88%',
  },
];

function parseCliArgs(argv) {
  const args = {
    alreaderDir: './alreader-import',
    alreaderDb: '',
    booksDir: 'F:\\Разное\\BOOKS',
    outDir: './alreader-export',
    dryRun: false,
    verifySamples: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--alreader-dir' && argv[i + 1]) {
      args.alreaderDir = argv[++i];
    } else if (token === '--alreader-db' && argv[i + 1]) {
      args.alreaderDb = argv[++i];
    } else if (token === '--books-dir' && argv[i + 1]) {
      args.booksDir = argv[++i];
    } else if (token === '--out-dir' && argv[i + 1]) {
      args.outDir = argv[++i];
    } else if (token === '--dry-run') {
      args.dryRun = true;
    } else if (token === '--verify-samples') {
      args.verifySamples = true;
    } else if (token === '-h' || token === '--help') {
      args.help = true;
    } else {
      throw new Error(`Unknown or incomplete argument: ${token}`);
    }
  }
  return args;
}

/**
 * Normalize a filename using AlReader's sync/ filename sanitization rule:
 * lowercases text and replaces every character outside Unicode letters/digits, `.`, and `_` with `_`.
 */
function sanitizeAlReaderName(name) {
  let out = '';
  for (const ch of name.toLowerCase()) {
    if (/[\p{L}\p{N}._]/u.test(ch)) {
      out += ch;
    } else {
      out += '_';
    }
  }
  return out;
}

function collapseUnderscores(name) {
  return name.replace(/_+/g, '_');
}

function isSupportedBookFile(name) {
  const low = name.toLowerCase();
  return SUPPORTED_BOOK_EXTENSIONS.some((ext) => low.endsWith(ext));
}

function isIndexableFile(name) {
  const low = name.toLowerCase();
  return (
    isSupportedBookFile(low) || STUB_BOOK_EXTENSIONS.some((ext) => low.endsWith(ext))
  );
}

function inferFormatExt(fileName) {
  const low = fileName.toLowerCase();
  if (low.endsWith('.fb2.zip') || low.endsWith('.fb2')) return 'fb2';
  if (low.endsWith('.epub')) return 'epub';
  const m = /\.([a-z0-9]{1,8})$/i.exec(low);
  return m?.[1]?.toLowerCase() || 'file';
}

function formatStubTitle(fileName) {
  const withoutExt = fileName.replace(/\.[a-z0-9]{1,8}$/i, '');
  return withoutExt.replace(/_+/g, ' ').trim() || fileName;
}

function stripArchiveExtensionForFb2(name) {
  const low = name.toLowerCase();
  if (low.endsWith('.fb2.zip')) return name.slice(0, -4);
  if (low.endsWith('_fb2.zip')) return `${name.slice(0, -8)}.fb2`;
  return null;
}

function formatIsoLocal(ms) {
  if (!ms) return '';
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

async function buildFolioBridge(tempDir) {
  const outFile = path.join(tempDir, 'folio-bridge.mjs');
  await esbuild.build({
    stdin: {
      contents: `
        export { ingestFromOpfs } from './src/parsers/ingestService';
        export { scanEpubChaptersForSearch } from './src/parsers/epubParser';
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
    packages: 'bundle',
    logLevel: 'silent',
  });
  return import(pathToFileURL(outFile).href);
}

function createDiskBackedFileStore() {
  const pathsByKey = new Map();
  const bytesByKey = new Map();

  return {
    registerDiskFile(key, fullPath) {
      bytesByKey.delete(key);
      pathsByKey.set(key, fullPath);
    },
    async writeFromStream(key, stream) {
      const reader = stream.getReader();
      const chunks = [];
      let total = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          chunks.push(new Uint8Array(value));
          total += value.byteLength;
        }
      }
      const merged = new Uint8Array(total);
      let off = 0;
      for (const c of chunks) {
        merged.set(c, off);
        off += c.byteLength;
      }
      pathsByKey.delete(key);
      bytesByKey.set(key, merged);
      return total;
    },
    async writeBytes(key, data) {
      pathsByKey.delete(key);
      bytesByKey.set(key, new Uint8Array(data));
    },
    async getFile(key) {
      if (pathsByKey.has(key)) {
        return fs.openAsBlob(pathsByKey.get(key));
      }
      if (bytesByKey.has(key)) {
        const b = bytesByKey.get(key);
        return new Blob([b]);
      }
      return null;
    },
    async exists(key) {
      return pathsByKey.has(key) || bytesByKey.has(key);
    },
    async getSize(key) {
      if (pathsByKey.has(key)) {
        return fs.statSync(pathsByKey.get(key)).size;
      }
      return bytesByKey.get(key)?.byteLength ?? 0;
    },
    async deleteFile(key) {
      pathsByKey.delete(key);
      bytesByKey.delete(key);
    },
    async listKeys() {
      return Array.from(new Set([...pathsByKey.keys(), ...bytesByKey.keys()]));
    },
  };
}

/**
 * Scan `--books-dir` recursively and inspect `.zip` / `.fb2.zip` central directories
 * so transliterated inner `.fb2` entries match directly to their outer archive files.
 */
async function indexBooksDirectory(booksDir) {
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
    addMapping(bySanitizedExact, outerSan, { ...item, matchSize: item.fileSize, archiveInnerPath: undefined });
    addMapping(bySanitizedCollapsed, collapseUnderscores(outerSan), {
      ...item,
      matchSize: item.fileSize,
      archiveInnerPath: undefined,
    });

    const strippedFb2 = stripArchiveExtensionForFb2(item.fileName);
    if (strippedFb2) {
      const strippedSan = sanitizeAlReaderName(strippedFb2);
      addMapping(bySanitizedExact, strippedSan, { ...item, matchSize: item.fileSize, archiveInnerPath: undefined });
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

function resolveAlReaderDbPath(alreaderDir, explicitDbPath) {
  const candidates = [
    explicitDbPath ? path.resolve(explicitDbPath) : null,
    path.join(path.resolve(alreaderDir), 'adb-extracted', 'apps', 'com.neverland.alreader', 'db', 'alreader.db'),
    path.join(path.resolve(alreaderDir), 'alreader.db'),
  ].filter(Boolean);

  for (const p of candidates) {
    if (fs.existsSync(p) && fs.statSync(p).isFile()) {
      return p;
    }
  }
  return null;
}

function parseRlistFname(fname) {
  const raw = String(fname ?? '');
  const archiveIdx = raw.indexOf(':/');
  const outerFull = archiveIdx >= 0 ? raw.slice(0, archiveIdx) : raw;
  const relPath = outerFull
    .replace(/^\/storage\/emulated\/\d+\/books\//i, '')
    .replace(/^\/storage\/sdcard\d+\/books\//i, '');

  let innerName = path.posix.basename(outerFull);
  let archiveInnerPath;
  if (archiveIdx >= 0) {
    const rest = raw.slice(archiveIdx + 2);
    if (!rest.includes(':/') && rest.trim()) {
      archiveInnerPath = rest.replace(/^\/+/, '');
      innerName = path.posix.basename(archiveInnerPath);
    }
  }
  return {
    relPath,
    outerName: path.posix.basename(outerFull),
    innerName,
    archiveInnerPath,
  };
}

function readAlReaderHistoryDb(alreaderDir, explicitDbPath) {
  const dbPath = resolveAlReaderDbPath(alreaderDir, explicitDbPath);
  if (!dbPath) {
    return { dbPath: null, entries: [] };
  }

  const db = new DatabaseSync(dbPath, { open: true, readOnly: true });
  try {
    const rows = db
      .prepare('SELECT _ID, FNAME, POS, SZ, DF, R2 FROM RLIST ORDER BY DF DESC')
      .all();
    const entries = [];
    for (const row of rows) {
      const df = Number(row.DF ?? 0);
      if (!Number.isFinite(df) || df <= 0) continue;
      const parsed = parseRlistFname(row.FNAME);
      const baseName = sanitizeAlReaderName(parsed.innerName || parsed.outerName);
      const r2BaseName = row.R2 ? sanitizeAlReaderName(String(row.R2)) : undefined;
      entries.push({
        id: Number(row._ID ?? 0),
        syncFileName: `RLIST#${row._ID}`,
        source: 'alreader.db:RLIST',
        relPathHint: parsed.relPath,
        archiveInnerHint: parsed.archiveInnerPath,
        baseName,
        r2BaseName,
        hexToken: '',
        alPos: Number(row.POS ?? 0),
        alTotalOverride: Number(row.SZ ?? 0),
        mtimeMs: Math.round(df),
      });
    }
    return { dbPath, entries };
  } finally {
    db.close();
  }
}

function matchRlistEntryToDisk(rec, diskIndex) {
  const relHit = rec.relPathHint
    ? diskIndex.byRelPathLower.get(rec.relPathHint.toLowerCase())
    : undefined;
  if (relHit) {
    let matchSize = relHit.fileSize;
    let archiveInnerPath;
    if (relHit.innerEntries.length > 0) {
      const targetInner = rec.archiveInnerHint?.toLowerCase();
      const matchedInner = targetInner
        ? relHit.innerEntries.find(
            (ze) => ze.filename.replace(/\\/g, '/').toLowerCase() === targetInner
          )
        : undefined;
      if (matchedInner) {
        matchSize = matchedInner.uncompressedSize;
      }
      if (relHit.innerEntries.length > 1) {
        archiveInnerPath = matchedInner?.filename ?? relHit.innerEntries[0]?.filename;
      }
    }
    return {
      disk: {
        ...relHit,
        matchSize,
        archiveInnerPath,
      },
      snapshot: rec,
    };
  }
  return matchSyncRecordToDisk(rec, diskIndex);
}

function readAlReaderSyncFiles(alreaderDir) {
  const syncDir = path.join(path.resolve(alreaderDir), 'sync');
  if (!fs.existsSync(syncDir)) {
    throw new Error(`AlReader sync/ directory not found: ${syncDir}`);
  }

  const rawFiles = [];
  const entries = fs.readdirSync(syncDir, { withFileTypes: true });
  for (const ent of entries) {
    if (!ent.isFile()) continue;
    const fullPath = path.join(syncDir, ent.name);
    const dotIdx = ent.name.lastIndexOf('.');
    if (dotIdx <= 0) continue;

    const baseName = ent.name.slice(0, dotIdx);
    const hexToken = ent.name.slice(dotIdx + 1).toLowerCase();
    const st = fs.statSync(fullPath);
    const payload = fs.readFileSync(fullPath, 'utf8').trim();
    const match = /^#([^#]+)#(\d+)$/.exec(payload);
    if (!match) continue;

    rawFiles.push({
      syncFileName: ent.name,
      baseName,
      hexToken,
      deviceId: match[1],
      alPos: Number.parseInt(match[2], 10),
      mtimeMs: Math.round(st.mtimeMs),
    });
  }

  // Group snapshots by baseName so ongoing web serials or multi-edition duplicates produce 1 latest entry.
  const grouped = new Map();
  for (const rec of rawFiles) {
    let list = grouped.get(rec.baseName);
    if (!list) {
      list = [];
      grouped.set(rec.baseName, list);
    }
    list.push(rec);
  }

  const deduped = [];
  const unsupportedEntries = [];

  for (const [baseName, versions] of grouped.entries()) {
    versions.sort((a, b) => b.mtimeMs - a.mtimeMs || b.alPos - a.alPos);
    const latest = versions[0];
    if (!/\.(fb2|epub|zip|fb2\.zip)$/i.test(baseName)) {
      unsupportedEntries.push({
        ...latest,
        snapshotCount: versions.length,
        allVersions: versions,
      });
      continue;
    }
    deduped.push({
      ...latest,
      snapshotCount: versions.length,
      allVersions: versions,
    });
  }

  return {
    totalRawSyncFiles: rawFiles.length,
    uniqueBases: grouped.size,
    bookEntries: deduped,
    unsupportedEntries,
  };
}

function readAlReaderBookmarks(alreaderDir) {
  const favorPath = path.join(path.resolve(alreaderDir), 'favorAR.db');
  const bySanBase = new Map();
  if (!fs.existsSync(favorPath)) {
    return bySanBase;
  }
  const db = new DatabaseSync(favorPath, { open: true, readOnly: true });
  try {
    const rows = db
      .prepare('SELECT FNAME, PNAME, BNAME, POS, SZ, DF FROM BOOKMARKLIST ORDER BY DF ASC')
      .all();
    for (const row of rows) {
      const fname = String(row.FNAME ?? '');
      // Handle archive suffix `/path/file.fb2.zip:/inner.fb2` or plain `/path/file.fb2`
      const archiveSep = fname.indexOf(':/');
      const relevant = archiveSep >= 0 ? fname.slice(archiveSep + 2) : path.posix.basename(fname.replace(/\\/g, '/'));
      const san = sanitizeAlReaderName(path.posix.basename(relevant));
      if (!san) continue;
      let list = bySanBase.get(san);
      if (!list) {
        list = [];
        bySanBase.set(san, list);
      }
      list.push({
        text: String(row.BNAME ?? '').trim(),
        alPos: Number(row.POS ?? 0),
        alTotal: Number(row.SZ ?? 0),
        createdAt: Number(row.DF ?? Date.now()),
      });
    }
  } finally {
    db.close();
  }
  return bySanBase;
}

/**
 * Extract exact `alTotal` (rendered characters in AlReader) from `<sizeHex><alTotalCharsHex>`.
 * Prefers splitting right after the exact matching byte/uncompressed size hex when available.
 */
function parseAlTotalChars(hexToken, alPos, knownSizes = []) {
  for (const sz of knownSizes) {
    if (!sz || sz <= 0) continue;
    const szHex = sz.toString(16).toLowerCase();
    if (hexToken.startsWith(szHex) && hexToken.length > szHex.length) {
      const parsed = Number.parseInt(hexToken.slice(szHex.length), 16);
      if (Number.isFinite(parsed) && parsed > 0) {
        return parsed;
      }
    }
  }
  // Heuristic split: AlReader total length typically occupies trailing 5 or 6 hex digits (>= alPos).
  const len = hexToken.length;
  const candidates = [];
  for (const tailLen of [6, 5, 4]) {
    if (len > tailLen) {
      const tail = Number.parseInt(hexToken.slice(len - tailLen), 16);
      if (Number.isFinite(tail) && tail >= alPos && tail > 0) {
        candidates.push(tail);
      }
    }
  }
  if (candidates.length > 0) {
    // Smallest candidate >= alPos usually avoids stealing digits from sizeHex
    return Math.min(...candidates);
  }
  return Math.max(alPos, Number.parseInt(hexToken.slice(-6), 16) || alPos);
}

function matchSyncRecordToDisk(syncRec, diskIndex) {
  const exactHits = diskIndex.bySanitizedExact.get(syncRec.baseName);
  const candidates =
    exactHits && exactHits.length > 0
      ? exactHits
      : diskIndex.bySanitizedCollapsed.get(collapseUnderscores(syncRec.baseName));

  if (!candidates || candidates.length === 0) {
    return null;
  }
  if (candidates.length === 1) {
    return { disk: candidates[0], snapshot: syncRec };
  }

  // Disambiguate multiple files or multiple sync snapshots using uncompressed/file size hex prefix.
  for (const snap of syncRec.allVersions ?? [syncRec]) {
    for (const cand of candidates) {
      const sizes = [cand.matchSize, cand.fileSize].filter(Boolean);
      for (const sz of sizes) {
        if (snap.hexToken.startsWith(sz.toString(16).toLowerCase())) {
          return { disk: cand, snapshot: snap };
        }
      }
    }
  }

  // Fallback: prefer EPUB or newest single candidate
  return { disk: candidates[0], snapshot: syncRec };
}

function extractBlocksFromHtml(domDoc, html) {
  const div = domDoc.createElement('div');
  div.innerHTML = html;
  const result = Array.from(div.querySelectorAll('[data-block]')).map((el) => ({
    blockIndex: Number.parseInt(el.getAttribute('data-block') ?? '0', 10) || 0,
    text: el.textContent ?? '',
  }));
  div.innerHTML = '';
  return result;
}

function stripTagsPlainText(html) {
  return html
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, '\u00a0')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

function resolveAnchorAtBodyOffset(chapterEntries, folioBodyChars, targetChar, updatedAt) {
  const clampedTarget = Math.max(0, Math.min(folioBodyChars, Math.round(targetChar)));
  let cum = 0;

  for (const ch of chapterEntries) {
    const chEnd = cum + ch.charLen;
    if (clampedTarget <= chEnd || ch.chapterIndex === chapterEntries.length - 1) {
      let blockCum = cum;
      for (const blk of ch.blocks) {
        const blkLen = blk.text.length;
        if (clampedTarget <= blockCum + blkLen || blk === ch.blocks[ch.blocks.length - 1]) {
          const charOffset = Math.max(0, Math.min(blkLen, clampedTarget - blockCum));
          const contextBefore = blk.text.slice(Math.max(0, charOffset - 20), charOffset);
          const contextAfter = blk.text.slice(charOffset, Math.min(blkLen, charOffset + 20));
          const globalPercent =
            folioBodyChars > 0
              ? Math.max(0, Math.min(100, Math.round((clampedTarget / folioBodyChars) * 10000) / 100))
              : 0;
          return {
            anchor: {
              chapterId: ch.chapterId,
              chapterIndex: ch.chapterIndex,
              blockIndex: blk.blockIndex,
              charOffset,
              contextBefore,
              contextAfter,
              globalPercent,
              updatedAt,
            },
            chapterTitle: ch.title,
            blockText: blk.text,
          };
        }
        blockCum += blkLen;
      }

      // Empty chapter fallback
      const globalPercent =
        folioBodyChars > 0
          ? Math.max(0, Math.min(100, Math.round((clampedTarget / folioBodyChars) * 10000) / 100))
          : 0;
      return {
        anchor: {
          chapterId: ch.chapterId,
          chapterIndex: ch.chapterIndex,
          blockIndex: 0,
          charOffset: 0,
          contextBefore: '',
          contextAfter: '',
          globalPercent,
          updatedAt,
        },
        chapterTitle: ch.title,
        blockText: '',
      };
    }
    cum = chEnd;
  }

  return {
    anchor: {
      chapterId: 'sec-0',
      chapterIndex: 0,
      blockIndex: 0,
      charOffset: 0,
      contextBefore: '',
      contextAfter: '',
      globalPercent: 0,
      updatedAt,
    },
    chapterTitle: '',
    blockText: '',
  };
}

function mapAlReaderPosToFolioChar(alPos, alTotal, folioBodyChars, footnotesChars) {
  if (folioBodyChars <= 0) return 0;
  if (alPos <= 0) return 0;

  const effectiveTotal = Math.max(alPos, alTotal || 0);
  const alBodyEnd =
    footnotesChars > 0 && effectiveTotal > folioBodyChars
      ? Math.max(folioBodyChars, effectiveTotal - footnotesChars)
      : effectiveTotal;

  if (alBodyEnd <= 0) {
    return Math.min(folioBodyChars, alPos);
  }

  // Because AlReader appends FB2 <body name="notes"> at the end after the main text,
  // main-body character offsets match 1:1 whenever body length is within 5% of AlReader body length.
  const relDiff = Math.abs(folioBodyChars - alBodyEnd) / alBodyEnd;
  if (relDiff < 0.05) {
    return Math.min(folioBodyChars, alPos);
  }
  return Math.min(folioBodyChars, Math.round(Math.min(alPos, alBodyEnd) * (folioBodyChars / alBodyEnd)));
}

async function processSingleMatchedBook({
  match,
  bridge,
  fileStore,
  domDoc,
  bookmarksMap,
}) {
  const { disk, snapshot } = match;
  await bridge.clearFolioDBDataForTests();

  const opfsKey = 'alreader_import_current';
  fileStore.registerDiskFile(opfsKey, disk.fullPath);

  const relPathForLocal = disk.archiveInnerPath
    ? `${disk.relPosix}::${disk.archiveInnerPath}`
    : disk.relPosix;

  const ingestRes = await bridge.ingestFromOpfs(
    {
      opfsKey,
      relativePath: relPathForLocal,
      fileName: disk.fileName,
      archiveInnerPath: disk.archiveInnerPath,
    },
    fileStore
  );

  if (ingestRes.kind !== 'book') {
    return { skippedReason: `ingest-kind:${ingestRes.kind}`, disk, snapshot };
  }

  const meta = ingestRes.metadata;
  const blob = await fs.openAsBlob(disk.fullPath);
  const contentHash = await bridge.computeSampledContentHash(blob);
  const bookId = `bk_${contentHash.slice(0, 24)}`;

  const sourceUri = bridge.formatSourceUri({
    providerType: 'local',
    relativePath: relPathForLocal,
  });
  const pathSuffix = bridge.normalizePathSuffix(sourceUri);
  const fileName = bridge.normalizeFileName(path.basename(disk.fullPath));

  const chapterEntries = [];
  let folioBodyChars = 0;

  if (meta.format === 'epub') {
    await bridge.scanEpubChaptersForSearch(
      meta,
      0,
      (ch) => {
        const blocks = extractBlocksFromHtml(domDoc, ch.html);
        const charLen = blocks.reduce((acc, b) => acc + b.text.length, 0);
        const tocTitle = meta.toc.find((t) => t.chapterIndex === ch.chapterIndex)?.title;
        chapterEntries.push({
          chapterIndex: ch.chapterIndex,
          chapterId: ch.chapterId,
          title: tocTitle || ch.title,
          blocks,
          charLen,
        });
        folioBodyChars += charLen;
      },
      undefined,
      fileStore
    );
  } else {
    const cachedChapters = await bridge.getBookChapters(meta.pathHash);
    const chaptersByIdx = new Map(cachedChapters.map((c) => [c.chapterIndex, c]));
    for (let i = 0; i < meta.chapterCount; i += 1) {
      const ch = chaptersByIdx.get(i);
      if (!ch) continue;
      const blocks = extractBlocksFromHtml(domDoc, ch.html);
      const charLen = blocks.reduce((acc, b) => acc + b.text.length, 0);
      chapterEntries.push({
        chapterIndex: i,
        chapterId: ch.chapterId,
        title: ch.title,
        blocks,
        charLen,
      });
      folioBodyChars += charLen;
    }
  }

  const fns = await bridge.getBookFootnotes(meta.pathHash);
  const footnotesChars = fns.reduce((acc, f) => acc + stripTagsPlainText(f.html).length, 0);

  const alTotal =
    snapshot.alTotalOverride && snapshot.alTotalOverride > 0
      ? snapshot.alTotalOverride
      : parseAlTotalChars(snapshot.hexToken, snapshot.alPos, [disk.matchSize, disk.fileSize]);
  const targetBodyChar = mapAlReaderPosToFolioChar(
    snapshot.alPos,
    alTotal,
    folioBodyChars,
    footnotesChars
  );
  const resolved = resolveAnchorAtBodyOffset(
    chapterEntries,
    folioBodyChars,
    targetBodyChar,
    snapshot.mtimeMs
  );

  // Convert any AlReader BOOKMARKLIST rows for this book
  const rawBookmarks =
    bookmarksMap.get(snapshot.baseName) ??
    (snapshot.r2BaseName ? bookmarksMap.get(snapshot.r2BaseName) : undefined) ??
    [];
  const bookmarks = rawBookmarks.map((bm, idx) => {
    const bmAlTotal = bm.alTotal > 0 ? bm.alTotal : alTotal;
    const bmTargetChar = mapAlReaderPosToFolioChar(
      bm.alPos,
      bmAlTotal,
      folioBodyChars,
      footnotesChars
    );
    const bmResolved = resolveAnchorAtBodyOffset(
      chapterEntries,
      folioBodyChars,
      bmTargetChar,
      bm.createdAt
    );
    return {
      id: `bm_alr_${bookId}_${idx}_${bm.createdAt}`,
      anchor: bmResolved.anchor,
      label: bm.text.slice(0, 80) || bmResolved.chapterTitle || `Bookmark ${idx + 1}`,
      createdAt: bm.createdAt,
    };
  });

  const author = meta.authors[0] || undefined;
  const title = meta.title || disk.fileName;

  const progressEntry = {
    bookId,
    contentHash,
    pathSuffix,
    fileName,
    sourceUri,
    format: meta.format,
    title,
    author,
    p: resolved.anchor.globalPercent,
    t: snapshot.mtimeMs,
  };

  const stateFile = {
    bookId,
    updatedAt: snapshot.mtimeMs,
    percent: resolved.anchor.globalPercent,
    format: meta.format,
    anchor: resolved.anchor,
    bookmarks: bookmarks.length > 0 ? bookmarks : undefined,
    contentHash,
    pathSuffix,
    fileName,
    sourceUri,
    title,
    author,
  };

  return {
    bookId,
    progressEntry,
    stateFile,
    diagnostics: {
      relPosix: relPathForLocal,
      alPos: snapshot.alPos,
      alTotal,
      folioBodyChars,
      footnotesChars,
      chapterTitle: resolved.chapterTitle,
      blockText: resolved.blockText,
      syncFileName: snapshot.syncFileName,
      lastReadIso: formatIsoLocal(snapshot.mtimeMs),
    },
  };
}

async function buildUnsupportedStubEntry({ rec, diskMatch, bridge }) {
  const disk = diskMatch?.disk ?? null;
  const snapshot = diskMatch?.snapshot ?? rec;
  const displayFileName = disk ? disk.fileName : snapshot.baseName;
  const relPosix = disk ? disk.relPosix : snapshot.baseName;
  const format = inferFormatExt(displayFileName);
  const title = formatStubTitle(displayFileName);

  let contentHash = '';
  if (disk) {
    const blob = await fs.openAsBlob(disk.fullPath);
    contentHash = await bridge.computeSampledContentHash(blob);
  } else {
    contentHash = crypto
      .createHash('sha256')
      .update(`alreader-stub:${snapshot.baseName}`)
      .digest('hex');
  }

  const bookId = `bk_${contentHash.slice(0, 24)}`;
  const sourceUri = bridge.formatSourceUri({
    providerType: 'local',
    relativePath: relPosix,
  });
  const pathSuffix = bridge.normalizePathSuffix(sourceUri);
  const fileName = bridge.normalizeFileName(displayFileName);

  const alTotal = parseAlTotalChars(snapshot.hexToken, snapshot.alPos, disk ? [disk.fileSize] : []);
  const percent =
    alTotal > 0 ? Math.min(100, Math.max(0, Math.round((snapshot.alPos / alTotal) * 10000) / 100)) : 0;

  const anchor = {
    chapterId: 'stub-0',
    chapterIndex: 0,
    blockIndex: 0,
    charOffset: 0,
    contextBefore: '',
    contextAfter: '',
    globalPercent: percent,
    updatedAt: snapshot.mtimeMs,
  };

  return {
    bookId,
    progressEntry: {
      bookId,
      contentHash,
      pathSuffix,
      fileName,
      sourceUri,
      format,
      title,
      p: percent,
      t: snapshot.mtimeMs,
    },
    stateFile: {
      bookId,
      updatedAt: snapshot.mtimeMs,
      percent,
      format,
      anchor,
      contentHash,
      pathSuffix,
      fileName,
      sourceUri,
      title,
    },
    diagnostics: {
      relPosix,
      matchedOnDisk: Boolean(disk),
      format,
      percent,
      syncFileName: snapshot.syncFileName,
    },
  };
}

async function main() {
  const args = parseCliArgs(process.argv.slice(2));
  if (args.help) {
    console.log(
      'Usage: node scripts/import-alreader.mjs [--alreader-dir ./alreader-import] [--books-dir "F:\\Разное\\BOOKS"] [--out-dir ./alreader-export] [--dry-run] [--verify-samples]'
    );
    process.exit(0);
  }

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'folio-alreader-'));
  const win = new Window();

  try {
    const [bridge, syncScan, diskIndex, rlistScan] = await Promise.all([
      buildFolioBridge(tempDir),
      Promise.resolve(readAlReaderSyncFiles(args.alreaderDir)),
      indexBooksDirectory(args.booksDir),
      Promise.resolve(readAlReaderHistoryDb(args.alreaderDir, args.alreaderDb)),
    ]);
    const bookmarksMap = readAlReaderBookmarks(args.alreaderDir);

    const fileStore = createDiskBackedFileStore();
    bridge.setPlatformFileStore(fileStore);

    const matchedPairs = [];
    const unmatchedRlist = [];
    const matchedDiskRelLower = new Set();
    const coveredSanBases = new Set();

    const markDiskCovered = (disk, snapshot) => {
      matchedDiskRelLower.add(disk.relPosix.toLowerCase());
      const addSan = (s) => {
        if (!s) return;
        coveredSanBases.add(s);
        coveredSanBases.add(collapseUnderscores(s));
      };
      addSan(snapshot?.baseName);
      addSan(snapshot?.r2BaseName);
      addSan(sanitizeAlReaderName(disk.fileName));
      const stripped = stripArchiveExtensionForFb2(disk.fileName);
      if (stripped) addSan(sanitizeAlReaderName(stripped));
      for (const ze of disk.innerEntries ?? []) {
        addSan(sanitizeAlReaderName(path.posix.basename(ze.filename.replace(/\\/g, '/'))));
      }
    };

    let rlistMatchedCount = 0;
    for (const rec of rlistScan.entries) {
      const m = matchRlistEntryToDisk(rec, diskIndex);
      if (m) {
        const key = m.disk.relPosix.toLowerCase();
        if (!matchedDiskRelLower.has(key)) {
          matchedPairs.push(m);
          rlistMatchedCount += 1;
        }
        markDiskCovered(m.disk, rec);
      } else {
        unmatchedRlist.push(rec);
      }
    }

    let syncFallbackMatchedCount = 0;
    const unmatchedBooks = [];
    for (const rec of syncScan.bookEntries) {
      const m = matchSyncRecordToDisk(rec, diskIndex);
      if (m) {
        const key = m.disk.relPosix.toLowerCase();
        if (matchedDiskRelLower.has(key)) {
          continue;
        }
        matchedPairs.push(m);
        syncFallbackMatchedCount += 1;
        markDiskCovered(m.disk, rec);
      } else if (
        !coveredSanBases.has(rec.baseName) &&
        !coveredSanBases.has(collapseUnderscores(rec.baseName))
      ) {
        unmatchedBooks.push(rec);
      }
    }

    // If `--verify-samples` ONLY, test the 3 ground-truth books.
    const targetPairs = args.verifySamples
      ? matchedPairs.filter((m) =>
          VERIFY_SAMPLE_SPECS.some((spec) => m.disk.relPosix.includes(spec.matchSub))
        )
      : matchedPairs;

    console.log(
      `[import-alreader] RLIST DB (${rlistScan.dbPath ?? 'none'}): ${rlistScan.entries.length} entries (${rlistMatchedCount} matched on disk, ${unmatchedRlist.length} unmatched).`
    );
    console.log(
      `[import-alreader] Sync files: ${syncScan.totalRawSyncFiles} raw -> ${syncScan.uniqueBases} unique bases (${syncFallbackMatchedCount} extra FB2/EPUB matched outside RLIST, ${syncScan.unsupportedEntries.length} unsupported-format stubs).`
    );
    console.log(
      `[import-alreader] Indexed ${diskIndex.candidates.length} files under ${diskIndex.absRoot}.`
    );
    console.log(
      `[import-alreader] Processing ${targetPairs.length} matched book(s) + ${args.verifySamples ? 0 : syncScan.unsupportedEntries.length} stub(s) (${unmatchedBooks.length} unmatched sync entries)...`
    );

    const resultsByBookId = new Map();
    const parseErrors = [];

    for (let idx = 0; idx < targetPairs.length; idx += 1) {
      const pair = targetPairs[idx];
      try {
        const res = await processSingleMatchedBook({
          match: pair,
          bridge,
          fileStore,
          domDoc: win.document,
          bookmarksMap,
        });
        if (res.skippedReason) {
          parseErrors.push(`${pair.disk.relPosix} (${res.skippedReason})`);
          continue;
        }
        const existing = resultsByBookId.get(res.bookId);
        if (!existing || res.stateFile.updatedAt > existing.stateFile.updatedAt) {
          resultsByBookId.set(res.bookId, res);
        }
      } catch (err) {
        parseErrors.push(
          `${pair.disk.relPosix} (${err instanceof Error ? err.message : String(err)})`
        );
      }

      if (!args.verifySamples && (idx + 1) % 50 === 0) {
        console.log(`[import-alreader] Parsed ${idx + 1}/${targetPairs.length}...`);
      }
    }

    const exportedStubsDiagnostics = [];
    if (!args.verifySamples) {
      for (const rec of syncScan.unsupportedEntries) {
        const stubMatch = matchSyncRecordToDisk(rec, diskIndex);
        const stubRes = await buildUnsupportedStubEntry({
          rec,
          diskMatch: stubMatch,
          bridge,
        });
        const existing = resultsByBookId.get(stubRes.bookId);
        if (!existing || stubRes.stateFile.updatedAt > existing.stateFile.updatedAt) {
          resultsByBookId.set(stubRes.bookId, stubRes);
        }
        exportedStubsDiagnostics.push(stubRes.diagnostics);
      }
    }

    const exported = Array.from(resultsByBookId.values()).sort(
      (a, b) => b.progressEntry.t - a.progressEntry.t
    );

    const sampleReports = [];
    for (const spec of VERIFY_SAMPLE_SPECS) {
      const hit = exported.find((e) => e.diagnostics.relPosix.includes(spec.matchSub));
      if (!hit) {
        sampleReports.push(`${spec.label}: NOT MATCHED / MISSING`);
        continue;
      }
      const a = hit.stateFile.anchor;
      sampleReports.push(
        [
          `${spec.label}`,
          `  File: ${hit.diagnostics.relPosix}`,
          `  bookId: ${hit.bookId} | sourceUri: ${hit.stateFile.sourceUri}`,
          `  Last read: ${hit.diagnostics.lastReadIso} | Sync file: ${hit.diagnostics.syncFileName}`,
          `  AlReader offset: ${hit.diagnostics.alPos}/${hit.diagnostics.alTotal} (${spec.expectedPercent}) | Folio body: ${hit.diagnostics.folioBodyChars} chars (+${hit.diagnostics.footnotesChars} footnote chars)`,
          `  Resolved chapter [${a.chapterIndex}] (${a.chapterId}): "${hit.diagnostics.chapterTitle}"`,
          `  Anchor: blockIndex=${a.blockIndex}, charOffset=${a.charOffset}, globalPercent=${a.globalPercent}%`,
          `  contextBefore: ${JSON.stringify(a.contextBefore)}`,
          `  contextAfter:  ${JSON.stringify(a.contextAfter)}`,
          `  Block excerpt: ${JSON.stringify(hit.diagnostics.blockText.slice(0, 140))}`,
        ].join('\n')
      );
    }

    if (args.verifySamples) {
      console.log('\n=== Reference Sample Verification ===\n');
      console.log(sampleReports.join('\n\n'));
      return;
    }

    const yearCounts = new Map();
    for (const item of exported) {
      const yr = item.progressEntry.t ? String(new Date(item.progressEntry.t).getFullYear()) : 'unknown';
      yearCounts.set(yr, (yearCounts.get(yr) ?? 0) + 1);
    }
    const yearSummary = Array.from(yearCounts.entries())
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([yr, cnt]) => `${yr}: ${cnt}`);

    const reportLines = [
      '=== AlReader -> Folio Reader Import Report ===',
      `Generated: ${new Date().toISOString()}`,
      `AlReader dir: ${path.resolve(args.alreaderDir)}`,
      `AlReader DB:  ${rlistScan.dbPath ?? '(not found — fell back to sync/ mtime)'}`,
      `Books root:   ${diskIndex.absRoot}`,
      `Output dir:   ${path.resolve(args.outDir)}${args.dryRun ? ' (DRY RUN — no files written)' : ''}`,
      '',
      `RLIST entries (alreader.db):      ${rlistScan.entries.length} (${rlistMatchedCount} matched on disk, ${unmatchedRlist.length} unmatched)`,
      `Raw sync/ files found:            ${syncScan.totalRawSyncFiles} (${syncScan.uniqueBases} unique bases; ${syncFallbackMatchedCount} extra FB2/EPUB matched outside RLIST)`,
      `Disk files scanned:               ${diskIndex.candidates.length}`,
      `Matched FB2/EPUB + stubs exported:${exported.length} (${exportedStubsDiagnostics.length} stub entries)`,
      `Unmatched FB2/EPUB sync entries:  ${unmatchedBooks.length}`,
      `Parse errors / multi-archives:    ${parseErrors.length}`,
      '',
      '--- Exported History by Year ---',
      ...yearSummary,
      '',
      '--- Reference Book Anchor Verification ---',
      ...sampleReports,
      '',
      '--- Exported Unsupported-Format Stub Entries ---',
      ...(exportedStubsDiagnostics.length > 0
        ? exportedStubsDiagnostics.map(
            (s) => `${s.relPosix} (.${s.format}, ${s.percent}%, matchedOnDisk=${s.matchedOnDisk}, sync=${s.syncFileName})`
          )
        : ['(none)']),
      '',
      '--- Unmatched FB2/EPUB Sync Entries ---',
      ...(unmatchedBooks.length > 0
        ? unmatchedBooks.map(
            (u) => `${u.baseName} (sync=${u.syncFileName}, pos=${u.alPos}, lastRead=${formatIsoLocal(u.mtimeMs)})`
          )
        : ['(none)']),
      ...(parseErrors.length > 0 ? ['', '--- Parse Errors ---', ...parseErrors] : []),
    ];

    const reportText = reportLines.join('\n') + '\n';

    if (args.dryRun) {
      console.log(reportText);
      return;
    }

    const absOut = path.resolve(args.outDir);
    const statesDir = path.join(absOut, 'states');
    fs.mkdirSync(statesDir, { recursive: true });
    fs.rmSync(path.join(absOut, 'recent.json'), { force: true });

    const progressIndex = exported.map((e) => e.progressEntry);

    fs.writeFileSync(
      path.join(absOut, 'progress-index.json.gz'),
      zlib.gzipSync(Buffer.from(JSON.stringify(progressIndex), 'utf8'))
    );
    for (const item of exported) {
      fs.writeFileSync(
        path.join(statesDir, `${item.bookId}.json`),
        JSON.stringify(item.stateFile, null, 2),
        'utf8'
      );
    }
    fs.writeFileSync(path.join(absOut, 'import-report.txt'), reportText, 'utf8');

    console.log(
      `[import-alreader] Exported ${exported.length} books into ${absOut} (progress-index.json.gz, states/*.json, import-report.txt).`
    );
  } finally {
    await Promise.resolve(win.close?.()).catch(() => {});
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('[import-alreader] Fatal error:', err);
  process.exit(1);
});
