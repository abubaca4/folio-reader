import path from 'node:path';
import {
  collapseUnderscores,
  sanitizeAlReaderName,
  stripArchiveExtensionForFb2,
} from './fileNames.mjs';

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

export function matchSyncRecordToDisk(syncRec, diskIndex) {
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

export function matchImportBooks(rlistScan, syncScan, diskIndex) {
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

  return {
    matchedPairs,
    unmatchedRlist,
    unmatchedBooks,
    rlistMatchedCount,
    syncFallbackMatchedCount,
  };
}
