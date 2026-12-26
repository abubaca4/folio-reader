import { getPlatform } from '@/platform';
import {
  extractBlocksFromChapterHtml,
  resolveAnchorPositionInChapterHtml,
} from './replacement/context';
export { recalculateBookStateAfterReplace } from './replacement/positions';
import { ensureCoverThumbnailForBook } from '@/storage/coverThumbnails';
import { getBookMetadata, getChapter, getFolioDB } from '@/storage/db';
import { isSameCachedEdition } from '@/storage/replacement/commit';
import { formatSourceUri, parseSourceUri, stripLocalCloudCachePrefix } from '@/storage/providers';
import type { BookMetadata, BookStateRecord, ReadingAnchor } from '@/types/book';
import {
  computeSampledContentHash,
  matchBookIdentity,
  mergeProgressMetadata,
  normalizeFileName,
  normalizePathSuffix,
  type ProgressIndexEntry,
} from './bookIdentity';

import { mergeBookmarks } from './conflictResolution';

export interface HistorySnapshot {
  entries: ProgressIndexEntry[];
  tombstones: Record<string, number>;
}

/** Read/modify/write both halves in one transaction, including across tabs. */
export async function editLocalHistory(
  edit: (current: HistorySnapshot) => HistorySnapshot
): Promise<HistorySnapshot> {
  const tx = (await getFolioDB()).transaction('syncCache', 'readwrite');
  const [index, deleted] = await Promise.all([
    tx.store.get('progressIndex'),
    tx.store.get('tombstones'),
  ]);
  const next = edit({
    entries: (index?.value ?? []) as ProgressIndexEntry[],
    tombstones: (deleted?.value ?? {}) as Record<string, number>,
  });
  const updatedAt = Date.now();
  await tx.store.put({ key: 'progressIndex', value: next.entries, updatedAt });
  await tx.store.put({ key: 'tombstones', value: next.tombstones, updatedAt });
  await tx.done;
  return next;
}

const progressIndexListeners = new Set<(entries: ProgressIndexEntry[]) => void>();

/** A positional section id or a partial phrase alone cannot establish book identity. */
export async function findEditionAnchor(book: BookMetadata, anchor?: ReadingAnchor) {
  if (!anchor || (anchor.contextBefore + anchor.contextAfter).trim().length < 8) return;
  const preferred = (book.chapterIds ?? book.spineHrefs)?.indexOf(anchor.chapterId) ?? -1;
  const first = preferred >= 0 ? preferred : anchor.chapterIndex;
  // Read one cached chapter at a time. Never extract an entire EPUB for duplicate detection.
  for (let i = -1; i < book.chapterCount; i++) {
    if (i === first) continue;
    const index = i < 0 ? first : i;
    if (index < 0 || index >= book.chapterCount) continue;
    const chapter = await getChapter(book.pathHash, index);
    if (
      chapter &&
      resolveAnchorPositionInChapterHtml(extractBlocksFromChapterHtml(chapter.html), anchor, true)
        ?.matchedByContext
    )
      return chapter;
  }
}

function chapterTitles(toc: BookMetadata['toc']): string[] {
  return toc.flatMap((item) => [item.title.trim(), ...chapterTitles(item.children)]);
}

export async function isNewerBookEdition(
  previous: BookMetadata,
  candidate: BookMetadata,
  state?: BookStateRecord
) {
  if (candidate.contentHash && candidate.contentHash === previous.contentHash) return false;
  const later =
    (candidate.remoteMtime ?? candidate.remoteLastModified ?? 0) >
    (previous.remoteMtime ?? previous.remoteLastModified ?? 0);
  if (
    candidate.totalChars > previous.totalChars &&
    (await findEditionAnchor(candidate, state?.anchor))
  )
    return true;
  if (previous.title !== candidate.title || previous.authors.join() !== candidate.authors.join())
    return false;
  const oldTitles = chapterTitles(previous.toc);
  if (!oldTitles.length || oldTitles.some((title) => !title)) return false;
  const titles = chapterTitles(candidate.toc);
  let matched = 0;
  for (const title of titles) if (title === oldTitles[matched]) matched++;
  if (matched !== oldTitles.length) return false;
  if (titles.length > oldTitles.length) {
    return (
      candidate.chapterCount > previous.chapterCount && candidate.totalChars > previous.totalChars
    );
  }
  return (
    previous.chapterCount === candidate.chapterCount &&
    later &&
    !!(previous.remoteMtime || previous.remoteLastModified)
  );
}

export function subscribeLocalProgressIndexUpdates(
  listener: (entries: ProgressIndexEntry[]) => void
): () => void {
  progressIndexListeners.add(listener);
  return () => {
    progressIndexListeners.delete(listener);
  };
}

export function notifyLocalProgressIndexUpdated(entries: ProgressIndexEntry[]): void {
  for (const listener of progressIndexListeners) {
    listener(entries);
  }
}

export function getProviderTypeFromSourceId(sourceId?: string): string | undefined {
  if (!sourceId) return undefined;
  const idx = sourceId.indexOf(':');
  return (idx >= 0 ? sourceId.slice(0, idx) : sourceId).toLowerCase();
}

export function extractCleanRemotePath(
  meta: Pick<BookMetadata, 'relativePath' | 'sourceUri'>
): string {
  if (meta.sourceUri) {
    const parsed = parseSourceUri(meta.sourceUri);
    if (parsed) {
      return stripLocalCloudCachePrefix(parsed.relativePath);
    }
  }
  return stripLocalCloudCachePrefix(meta.relativePath);
}

export function buildCleanSourceUri(meta: BookMetadata): string {
  const providerType = getProviderTypeFromSourceId(meta.sourceId) ?? 'local';
  const cleanPath = extractCleanRemotePath(meta);
  if (meta.sourceUri) {
    const parsed = parseSourceUri(meta.sourceUri);
    if (parsed) {
      return formatSourceUri({
        providerType: parsed.providerType,
        accountLabel: parsed.accountLabel,
        relativePath: cleanPath,
      });
    }
  }
  return formatSourceUri({
    providerType,
    relativePath: cleanPath,
  });
}

export function normalizeProgressIndexEntry(entry: ProgressIndexEntry): ProgressIndexEntry {
  if (!entry.sourceUri && !entry.pathSuffix) {
    return entry;
  }
  const parsedUri = entry.sourceUri ? parseSourceUri(entry.sourceUri) : null;
  const cleanSourceUri = parsedUri
    ? formatSourceUri({
        providerType: parsedUri.providerType,
        accountLabel: parsedUri.accountLabel,
        relativePath: stripLocalCloudCachePrefix(parsedUri.relativePath),
      })
    : entry.sourceUri;
  const cleanPathSuffix = cleanSourceUri
    ? normalizePathSuffix(cleanSourceUri)
    : entry.pathSuffix
      ? normalizePathSuffix(stripLocalCloudCachePrefix(entry.pathSuffix))
      : entry.pathSuffix;
  return {
    ...entry,
    sourceUri: cleanSourceUri,
    pathSuffix: cleanPathSuffix,
  };
}

export function sortProgressIndexEntries(
  entries: readonly ProgressIndexEntry[]
): ProgressIndexEntry[] {
  return entries.map(normalizeProgressIndexEntry).sort((a, b) => (b.t || 0) - (a.t || 0));
}

export function buildLocalProgressIndexEntry(
  meta: BookMetadata,
  state: BookStateRecord | undefined,
  bookId: string,
  contentHash: string
): ProgressIndexEntry {
  const providerType = getProviderTypeFromSourceId(meta.sourceId);
  const providerHashes =
    meta.providerHash && providerType ? { [providerType]: meta.providerHash } : undefined;
  const sourceUri = buildCleanSourceUri(meta);

  return {
    bookId,
    contentHash,
    pathSuffix: normalizePathSuffix(sourceUri),
    fileName: normalizeFileName(meta.fileName),
    sourceUri,
    sourceId: meta.sourceId || undefined,
    providerHashes,
    format: meta.format,
    archiveInnerPath: meta.archiveInnerPath,
    ...(meta.format === 'txt' && contentHash && meta.contentHash === contentHash
      ? {
          textEncoding: meta.textEncodingUpdatedAt ? meta.textEncoding : undefined,
          textEncodingUpdatedAt: meta.textEncodingUpdatedAt,
          textEncodingFingerprint: meta.textEncodingFingerprint,
        }
      : {}),
    fileSize: meta.fileSize > 0 ? meta.fileSize : undefined,
    title: meta.title || undefined,
    author: meta.authors[0] || undefined,
    p: Math.round((state?.percent ?? 0) * 100) / 100,
    t: Math.max(meta.lastOpenedAt || 0, state?.updatedAt || 0, meta.addedAt || 0),
    lastOpenedAt: meta.lastOpenedAt,
    anchor: state?.anchor,
    stateUpdatedAt: state?.updatedAt ?? 0,
    bookmarks: state?.bookmarks,
    bookmarkTombstones: state?.bookmarkTombstones,
    perBookOverrides: state?.perBookOverrides,
  };
}

/**
 * Always persists an opened book's lightweight history/progress entry into the local
 * IndexedDB `progressIndex` store — regardless of whether a cloud `SyncProvider` is connected —
 * so clearing cached book binaries never erases reading history or saved positions.
 */
export async function upsertLocalProgressIndexForBook(
  bookOrHash: string | BookMetadata,
  explicitState?: BookStateRecord,
  options?: { skipMetaWrite?: boolean }
): Promise<ProgressIndexEntry | null> {
  let meta = typeof bookOrHash === 'string' ? await getBookMetadata(bookOrHash) : bookOrHash;
  if (!meta) return null;

  const db = await getFolioDB();

  let contentHash = meta.contentHash ?? '';
  if (!contentHash && meta.opfsKey) {
    try {
      const blob = await getPlatform().fileStore.getFile(meta.opfsKey);
      if (blob) {
        contentHash = await computeSampledContentHash(blob);
      }
    } catch {
      // Fall back to pathHash below if OPFS blob is unavailable.
    }
  }

  const tx = db.transaction(['books', 'states', 'syncCache'], 'readwrite');
  const [latest, storedState, index, deletionRow] = await Promise.all([
    tx.objectStore('books').get(meta.pathHash),
    tx.objectStore('states').get(meta.pathHash),
    tx.objectStore('syncCache').get('progressIndex'),
    tx.objectStore('syncCache').get('tombstones'),
  ]);
  if (!isSameCachedEdition(meta, latest) || latest.cachedWithoutReading) return null;
  meta = latest;
  contentHash = latest.contentHash || contentHash;
  const state = storedState ?? explicitState;
  const existingList = (index?.value ?? []) as ProgressIndexEntry[];
  const providerType = getProviderTypeFromSourceId(meta.sourceId);
  const sourceUri = buildCleanSourceUri(meta);

  let bookId = meta.syncBookId;
  let loserEntry: ProgressIndexEntry | undefined;
  if (existingList.length > 0) {
    const matched = matchBookIdentity(existingList, {
      contentHash: contentHash || undefined,
      providerHash: meta.providerHash,
      providerHashKey: meta.sourceId ?? providerType,
      pathOrUri: sourceUri,
      fileName: meta.fileName,
      archiveInnerPath: meta.archiveInnerPath,
      title: meta.title,
      author: meta.authors[0],
    });
    if (
      matched &&
      contentHash &&
      matched.tier === 'contentHash' &&
      matched.entry.bookId !== bookId
    ) {
      // A pathHash-derived bookId assigned before the hash was known must not
      // stick: adopt the newest same-hash entry and drop this book's old entry.
      loserEntry = bookId ? existingList.find((e) => e.bookId === bookId) : undefined;
      bookId = matched.entry.bookId;
    } else if (!bookId && matched) {
      bookId = matched.entry.bookId;
    }
  }
  if (!bookId) {
    bookId = `bk_${(contentHash || meta.pathHash).slice(0, 24)}`;
  }

  if (
    !options?.skipMetaWrite &&
    (meta.syncBookId !== bookId ||
      (contentHash && meta.contentHash !== contentHash) ||
      meta.sourceUri !== sourceUri)
  ) {
    await tx.objectStore('books').put({
      ...latest,
      syncBookId: bookId,
      contentHash: contentHash || meta.contentHash,
      sourceUri,
    });
  }

  const prevEntry = existingList.find((e) => e.bookId === bookId);
  let nextEntry = buildLocalProgressIndexEntry(
    {
      ...meta,
      syncBookId: bookId,
      contentHash: contentHash || meta.contentHash,
      sourceUri,
    },
    state,
    bookId,
    contentHash || prevEntry?.contentHash || ''
  );

  // If no state row exists locally (e.g., cache-only or pre-state eviction), preserve richer existing progress.
  if (!state && prevEntry) {
    nextEntry = {
      ...nextEntry,
      p: prevEntry.p,
      t: Math.max(nextEntry.t, prevEntry.t),
      anchor: prevEntry.anchor ?? nextEntry.anchor,
      stateUpdatedAt: prevEntry.stateUpdatedAt ?? prevEntry.t,
      bookmarks: prevEntry.bookmarks,
      bookmarkTombstones: prevEntry.bookmarkTombstones,
      perBookOverrides: prevEntry.perBookOverrides ?? nextEntry.perBookOverrides,
    };
  }

  const deletions = (deletionRow?.value ?? {}) as Record<string, number>;
  if (deletions[bookId] !== undefined && nextEntry.t <= deletions[bookId]!) return null;
  if (prevEntry)
    Object.assign(
      nextEntry,
      mergeBookmarks(prevEntry, nextEntry),
      mergeProgressMetadata(nextEntry, prevEntry)
    );
  if (loserEntry)
    Object.assign(
      nextEntry,
      mergeBookmarks(loserEntry, nextEntry),
      mergeProgressMetadata(nextEntry, loserEntry)
    );
  const filtered = existingList.filter(
    (e) => e.bookId !== bookId && e.bookId !== loserEntry?.bookId
  );
  filtered.push(nextEntry);
  const sorted = sortProgressIndexEntries(filtered);
  await tx
    .objectStore('syncCache')
    .put({ key: 'progressIndex', value: sorted, updatedAt: Date.now() });
  await tx.done;
  if (!options?.skipMetaWrite && meta.coverAssetId) {
    await ensureCoverThumbnailForBook(meta, bookId).catch(() => null);
  }
  notifyLocalProgressIndexUpdated(sorted);
  return nextEntry;
}

export async function removeLocalProgressIndexEntries(params: {
  bookId?: string;
  sourceUri?: string;
  pathSuffix?: string;
}): Promise<boolean> {
  const targetBookId = params.bookId?.trim();
  const targetUri = params.sourceUri?.trim();
  const targetSuffix = params.pathSuffix?.trim().toLowerCase();
  if (!targetBookId && !targetUri && !targetSuffix) return false;

  let changed = false;
  const { entries } = await editLocalHistory(({ entries, tombstones }) => {
    const next = entries.filter(
      (entry) =>
        !(
          (targetBookId && entry.bookId === targetBookId) ||
          (targetUri && entry.sourceUri === targetUri) ||
          (!targetBookId &&
            !targetUri &&
            targetSuffix &&
            entry.pathSuffix.toLowerCase() === targetSuffix)
        )
    );
    changed = next.length !== entries.length;
    return { entries: next, tombstones };
  });
  if (changed) notifyLocalProgressIndexUpdated(entries);
  return changed;
}
