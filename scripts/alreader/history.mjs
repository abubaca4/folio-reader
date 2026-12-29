import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { isSupportedBookFile, sanitizeAlReaderName } from './fileNames.mjs';

function resolveAlReaderDbPath(alreaderDir, explicitDbPath) {
  const candidates = [
    explicitDbPath ? path.resolve(explicitDbPath) : null,
    path.join(
      path.resolve(alreaderDir),
      'adb-extracted',
      'apps',
      'com.neverland.alreader',
      'db',
      'alreader.db'
    ),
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

export function readAlReaderHistoryDb(alreaderDir, explicitDbPath) {
  const dbPath = resolveAlReaderDbPath(alreaderDir, explicitDbPath);
  if (!dbPath) {
    return { dbPath: null, entries: [] };
  }

  const db = new DatabaseSync(dbPath, { open: true, readOnly: true });
  try {
    const rows = db.prepare('SELECT _ID, FNAME, POS, SZ, DF, R2 FROM RLIST ORDER BY DF DESC').all();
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

export function readAlReaderSyncFiles(alreaderDir) {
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
    const destination = isSupportedBookFile(baseName) ? deduped : unsupportedEntries;
    destination.push({
      ...versions[0],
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

export function readAlReaderBookmarks(alreaderDir) {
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
      const relevant =
        archiveSep >= 0
          ? fname.slice(archiveSep + 2)
          : path.posix.basename(fname.replace(/\\/g, '/'));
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
