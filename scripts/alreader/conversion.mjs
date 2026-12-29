import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { formatStubTitle, inferFormatExt } from './fileNames.mjs';
import { matchSyncRecordToDisk } from './matching.mjs';
import { formatIsoLocal } from './report.mjs';

/**
 * Extract exact `alTotal` (rendered characters in AlReader) from `<sizeHex><alTotalCharsHex>`.
 * Prefers splitting right after the exact matching byte/uncompressed size hex when available.
 */
function parseAlTotalChars(hexToken, alPos, knownSizes = []) {
  for (const sz of knownSizes) {
    if (!sz || sz <= 0) continue;
    const szHex = sz.toString(16).toLowerCase();
    if (!hexToken.startsWith(szHex)) continue;
    const parsed = Number.parseInt(hexToken.slice(szHex.length), 16);
    if (Number.isFinite(parsed) && parsed > 0) {
      return parsed;
    }
  }
  return estimateAlTotalChars(hexToken, alPos);
}

function estimateAlTotalChars(hexToken, alPos) {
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
              ? Math.max(
                  0,
                  Math.min(100, Math.round((clampedTarget / folioBodyChars) * 10000) / 100)
                )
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
  return Math.min(
    folioBodyChars,
    Math.round(Math.min(alPos, alBodyEnd) * (folioBodyChars / alBodyEnd))
  );
}

async function collectChapters({ meta, bridge, fileStore, domDoc }) {
  const chapterEntries = [];
  let folioBodyChars = 0;
  const appendChapter = (chapter, title) => {
    const blocks = extractBlocksFromHtml(domDoc, chapter.html);
    const charLen = blocks.reduce((acc, block) => acc + block.text.length, 0);
    chapterEntries.push({
      chapterIndex: chapter.chapterIndex,
      chapterId: chapter.chapterId,
      title,
      blocks,
      charLen,
    });
    folioBodyChars += charLen;
  };

  if (meta.format === 'epub') {
    await bridge.scanEpubChaptersForSearch(
      meta,
      0,
      (chapter) => {
        const tocTitle = meta.toc.find(
          (entry) => entry.chapterIndex === chapter.chapterIndex
        )?.title;
        appendChapter(chapter, tocTitle || chapter.title);
      },
      undefined,
      fileStore
    );
  } else {
    const cachedChapters = await bridge.getBookChapters(meta.pathHash);
    const chaptersByIndex = new Map(
      cachedChapters.map((chapter) => [chapter.chapterIndex, chapter])
    );
    for (let i = 0; i < meta.chapterCount; i += 1) {
      const chapter = chaptersByIndex.get(i);
      if (chapter) appendChapter(chapter, chapter.title);
    }
  }
  return { chapterEntries, folioBodyChars };
}

async function processSingleMatchedBook({ match, bridge, fileStore, domDoc, bookmarksMap }) {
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

  const { chapterEntries, folioBodyChars } = await collectChapters({
    meta,
    bridge,
    fileStore,
    domDoc,
  });
  const fns = await bridge.getBookFootnotes(meta.pathHash);
  const footnotesChars = fns.reduce((acc, f) => acc + stripTagsPlainText(f.html).length, 0);

  const alTotal =
    snapshot.alTotalOverride && snapshot.alTotalOverride > 0
      ? snapshot.alTotalOverride
      : parseAlTotalChars(snapshot.hexToken, snapshot.alPos, [disk.matchSize, disk.fileSize]);
  const resolvePosition = (position, total, updatedAt) => {
    const bodyChar = mapAlReaderPosToFolioChar(position, total, folioBodyChars, footnotesChars);
    return resolveAnchorAtBodyOffset(chapterEntries, folioBodyChars, bodyChar, updatedAt);
  };
  const resolved = resolvePosition(snapshot.alPos, alTotal, snapshot.mtimeMs);

  // Convert any AlReader BOOKMARKLIST rows for this book
  const rawBookmarks =
    bookmarksMap.get(snapshot.baseName) ??
    (snapshot.r2BaseName ? bookmarksMap.get(snapshot.r2BaseName) : undefined) ??
    [];
  const bookmarks = rawBookmarks.map((bm, idx) => {
    const bmAlTotal = bm.alTotal > 0 ? bm.alTotal : alTotal;
    const bmResolved = resolvePosition(bm.alPos, bmAlTotal, bm.createdAt);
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
    anchor: resolved.anchor,
    bookmarks: bookmarks.length > 0 ? bookmarks : undefined,
  };

  return {
    bookId,
    progressEntry,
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
    alTotal > 0
      ? Math.min(100, Math.max(0, Math.round((snapshot.alPos / alTotal) * 10000) / 100))
      : 0;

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
      anchor,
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

function addLatestResult(resultsByBookId, result) {
  const existing = resultsByBookId.get(result.bookId);
  if (!existing || result.progressEntry.t > existing.progressEntry.t) {
    resultsByBookId.set(result.bookId, result);
  }
}

export async function convertImportBooks({
  targetPairs,
  verifySamples,
  context,
  syncScan,
  diskIndex,
}) {
  const resultsByBookId = new Map();
  const parseErrors = [];

  for (let idx = 0; idx < targetPairs.length; idx += 1) {
    const pair = targetPairs[idx];
    try {
      const res = await processSingleMatchedBook({
        match: pair,
        ...context,
      });
      if (res.skippedReason) {
        parseErrors.push(`${pair.disk.relPosix} (${res.skippedReason})`);
        continue;
      }
      addLatestResult(resultsByBookId, res);
    } catch (err) {
      parseErrors.push(
        `${pair.disk.relPosix} (${err instanceof Error ? err.message : String(err)})`
      );
    }

    if (!verifySamples && (idx + 1) % 50 === 0) {
      console.log(`[import-alreader] Parsed ${idx + 1}/${targetPairs.length}...`);
    }
  }

  const exportedStubsDiagnostics = [];
  if (!verifySamples) {
    for (const rec of syncScan.unsupportedEntries) {
      const stubMatch = matchSyncRecordToDisk(rec, diskIndex);
      const stubRes = await buildUnsupportedStubEntry({
        rec,
        diskMatch: stubMatch,
        bridge: context.bridge,
      });
      addLatestResult(resultsByBookId, stubRes);
      exportedStubsDiagnostics.push(stubRes.diagnostics);
    }
  }

  const exported = Array.from(resultsByBookId.values()).sort(
    (a, b) => b.progressEntry.t - a.progressEntry.t
  );

  return { exported, exportedStubsDiagnostics, parseErrors };
}
