import { getPlatform } from '@/platform';
import { resolveChapterIndexForAnchor } from '@/reader/anchor';
import { buildChapterMetrics, computeGlobalPercent } from '@/reader/chapterMetrics';
import { ensureCoverThumbnailForBook } from '@/storage/coverThumbnails';
import {
  getBookMetadata,
  getBookState,
  getPersistedProgressIndex,
  putBookMetadata,
  putPersistedProgressIndex,
} from '@/storage/db';
import { formatSourceUri, parseSourceUri, stripLocalCloudCachePrefix } from '@/storage/providers';
import type { BookMetadata, BookStateRecord } from '@/types/book';
import {
  computeSampledContentHash,
  matchBookIdentity,
  normalizeFileName,
  normalizePathSuffix,
  type ProgressIndexEntry,
} from './bookIdentity';

const progressIndexListeners = new Set<(entries: ProgressIndexEntry[]) => void>();

export function recalculateBookStateAfterReplace(
  prevMeta: BookMetadata,
  updatedMeta: BookMetadata,
  savedState: BookStateRecord | undefined,
  nowMs = Date.now()
): BookStateRecord | undefined {
  if (!savedState) return undefined;
  const prevMetrics = buildChapterMetrics(prevMeta);
  const newMetrics = buildChapterMetrics(updatedMeta);

  if (savedState.anchor) {
    const resolvedCh = resolveChapterIndexForAnchor(updatedMeta, savedState.anchor);
    const oldChIdx = Math.min(Math.max(0, savedState.anchor.chapterIndex), prevMetrics.chapterCount - 1);
    const oldTargetChar =
      (Math.max(0, Math.min(100, savedState.percent)) / 100) * prevMetrics.totalWeight;
    const oldChStart = prevMetrics.cumulativeStarts[oldChIdx] ?? 0;
    const approxOldOffsetInChapter = Math.max(0, oldTargetChar - oldChStart);
    const newChWeight = newMetrics.weights[resolvedCh] ?? 1;
    const clampedFrac = Math.max(
      0,
      Math.min(1, approxOldOffsetInChapter / Math.max(1, newChWeight))
    );
    const newPercent = computeGlobalPercent(newMetrics, resolvedCh, clampedFrac);
    return {
      ...savedState,
      percent: newPercent,
      updatedAt: Math.max(savedState.updatedAt, nowMs),
      anchor: {
        ...savedState.anchor,
        chapterIndex: resolvedCh,
        globalPercent: newPercent,
        updatedAt: nowMs,
      },
    };
  }

  const prevWeight = Math.max(1, prevMetrics.totalWeight);
  const newWeight = Math.max(1, newMetrics.totalWeight);
  const scaled = Math.max(
    0,
    Math.min(100, Math.round((((savedState.percent / 100) * prevWeight) / newWeight) * 10000) / 100)
  );
  return {
    ...savedState,
    percent: scaled,
    updatedAt: Math.max(savedState.updatedAt, nowMs),
  };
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

export function extractCleanRemotePath(meta: Pick<BookMetadata, 'relativePath' | 'sourceUri'>): string {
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

export function sortProgressIndexEntries(entries: readonly ProgressIndexEntry[]): ProgressIndexEntry[] {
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
    fileSize: meta.fileSize > 0 ? meta.fileSize : undefined,
    title: meta.title || undefined,
    author: meta.authors[0] || undefined,
    p: Math.round((state?.percent ?? 0) * 100) / 100,
    t: Math.max(meta.lastOpenedAt || 0, state?.updatedAt || 0, meta.addedAt || 0),
    anchor: state?.anchor,
    bookmarks: state?.bookmarks && state.bookmarks.length > 0 ? state.bookmarks : undefined,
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
  const meta =
    typeof bookOrHash === 'string' ? await getBookMetadata(bookOrHash) : bookOrHash;
  if (!meta) return null;

  const state = explicitState ?? (await getBookState(meta.pathHash));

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

  const existingList = await getPersistedProgressIndex();
  const providerType = getProviderTypeFromSourceId(meta.sourceId);
  const sourceUri = buildCleanSourceUri(meta);

  let bookId = meta.syncBookId;
  if (!bookId && existingList.length > 0) {
    const matched = matchBookIdentity(existingList, {
      contentHash: contentHash || undefined,
      providerHash: meta.providerHash,
      providerHashKey: meta.sourceId ?? providerType,
      pathOrUri: sourceUri,
      fileName: meta.fileName,
      title: meta.title,
      author: meta.authors[0],
    });
    if (matched) {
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
    await putBookMetadata({
      ...meta,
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
      bookmarks: prevEntry.bookmarks ?? nextEntry.bookmarks,
      perBookOverrides: prevEntry.perBookOverrides ?? nextEntry.perBookOverrides,
    };
  }

  const filtered = existingList.filter((e) => e.bookId !== bookId);
  filtered.push(nextEntry);
  const sorted = sortProgressIndexEntries(filtered);
  await putPersistedProgressIndex(sorted);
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

  const existingList = await getPersistedProgressIndex();
  if (existingList.length === 0) return false;

  const next = existingList.filter(
    (entry) =>
      !(
        (targetBookId && entry.bookId === targetBookId) ||
        (targetUri && entry.sourceUri === targetUri) ||
        (targetSuffix && entry.pathSuffix.toLowerCase() === targetSuffix)
      )
  );
  if (next.length === existingList.length) return false;

  const sorted = sortProgressIndexEntries(next);
  await putPersistedProgressIndex(sorted);
  notifyLocalProgressIndexUpdated(sorted);
  return true;
}
