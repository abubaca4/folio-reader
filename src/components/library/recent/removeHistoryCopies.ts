import { type UnifiedHistoryItem } from '@/components/library/recentHistory';
import { CacheManager, deleteCoverThumbnailForBook, resolveCloudSourcePathKey } from '@/storage';
import { getCloudSyncEngine, normalizePathSuffix, removeLocalProgressIndexEntries } from '@/sync';
import { isLocalOriginItem } from '../opening/librarySources';

function historyBookId(item: UnifiedHistoryItem): string | undefined {
  const book = item.localBook;
  return (
    item.bookId ??
    book?.syncBookId ??
    (book ? `bk_${(book.contentHash || book.pathHash).slice(0, 24)}` : undefined)
  );
}

export async function evictHistoryCopies(item: UnifiedHistoryItem) {
  if (!item.localBook) return;
  const cache = new CacheManager();
  // Retain progress from the most recently read copy last.
  for (const copy of [...(item.copies ?? [item])].reverse()) {
    if (copy.localBook) await cache.evictBook(copy.localBook.pathHash);
  }
}

export async function removeHistoryCopies(
  item: UnifiedHistoryItem,
  historyItems: UnifiedHistoryItem[]
) {
  const cache = new CacheManager();
  const copies = item.copies ?? [item];
  const retainedIds = new Set(
    historyItems
      .filter((other) => other.key !== item.key)
      .flatMap((item) => (item.copies ?? [item]).map(historyBookId))
      .filter((id): id is string => id !== undefined)
  );
  for (const copy of copies) {
    if (copy.localBook) {
      const id = historyBookId(copy);
      await cache.removeFromHistory(copy.localBook.pathHash, {
        preserveIndexEntry: Boolean(id && retainedIds.has(id)),
      });
    }
  }
  const syncEngine = getCloudSyncEngine();
  const removed = new Set<string>();
  for (const copy of copies) {
    const effectiveBookId = historyBookId(copy);
    if (effectiveBookId && retainedIds.has(effectiveBookId)) continue;
    if (effectiveBookId && removed.has(effectiveBookId)) continue;
    if (effectiveBookId) removed.add(effectiveBookId);
    await removeHistoryEntry(copy, effectiveBookId, syncEngine);
  }
}

async function removeHistoryEntry(
  copy: UnifiedHistoryItem,
  effectiveBookId: string | undefined,
  syncEngine: ReturnType<typeof getCloudSyncEngine>
) {
  const sourceUri = copy.archiveInnerPath ? undefined : copy.sourceUri;
  const pathSuffix =
    isLocalOriginItem(copy) && !sourceUri && copy.relativePath
      ? normalizePathSuffix(copy.relativePath)
      : undefined;
  if (syncEngine) {
    await syncEngine.removeBookFromHistory({
      bookId: effectiveBookId,
      sourceUri,
      pathSuffix,
      pathHash: copy.localBook?.pathHash,
    });
  } else {
    await deleteCoverThumbnailForBook({
      bookId: effectiveBookId,
      pathHash: copy.localBook?.pathHash,
      sourcePathKey: resolveCloudSourcePathKey({
        sourceId: copy.sourceId ?? copy.localBook?.sourceId,
        relativePath: copy.relativePath ?? copy.localBook?.relativePath,
        sourceUri: copy.sourceUri ?? copy.localBook?.sourceUri,
      }),
    }).catch(() => {});
    await removeLocalProgressIndexEntries({
      bookId: effectiveBookId,
      sourceUri,
      pathSuffix,
    });
  }
}
