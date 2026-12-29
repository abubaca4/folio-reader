import type { LocalFileStore } from '@/platform/types';
import { deleteBookState, deleteCoverThumbnail, getBookMetadata, listBooks } from '@/storage/db';
import { deleteCoverThumbnailForBook, resolveCloudSourcePathKey } from '@/storage/coverThumbnails';
import { removeBookPayload } from '@/storage/cacheManager';
import { forgetPdfPassword } from '@/parsers/pdfPassword';
import type { BookMetadata } from '@/types/book';
import type { ProgressIndexEntry } from '../bookIdentity';

export interface HistoryRemovalTarget {
  bookId?: string;
  sourceUri?: string;
  pathSuffix?: string;
  pathHash?: string;
}

interface HistoryMaintenance {
  getFileStore: () => LocalFileStore;
  now: () => number;
  getProgressIndex: () => Promise<ProgressIndexEntry[]>;
  recordHistoryDeletions: (ids: Set<string>, at: number) => Promise<void>;
  notifyHistoryRemoved: () => void;
  markProgressIndexDirty: () => Promise<void>;
  flushIfDirty: () => Promise<unknown>;
}

/**
 * Removes a book from reading history (`progress-index.json.gz`) without touching the
 * remote book file on cloud storage, recording a deletion tombstone so stale offline
 * devices propagate the deletion instead of resurrecting the book.
 */
export async function removeBookFromHistory(
  actions: HistoryMaintenance,
  params: HistoryRemovalTarget
): Promise<void> {
  const targetBookId = params.bookId?.trim();
  const targetUri = params.sourceUri?.trim();
  const targetSuffix = params.pathSuffix?.trim().toLowerCase();

  const matchesIndex = (entry: ProgressIndexEntry) =>
    (targetBookId && entry.bookId === targetBookId) ||
    (targetUri && entry.sourceUri === targetUri) ||
    (!targetBookId &&
      !targetUri &&
      targetSuffix &&
      entry.pathSuffix.toLowerCase() === targetSuffix);

  const deletedBookIds = new Set<string>();
  if (targetBookId) {
    deletedBookIds.add(targetBookId);
  }

  // Update local cached progress index cleanly right away.
  const localIdx = await actions.getProgressIndex();
  const matchedEntries = localIdx.filter(matchesIndex);
  for (const entry of matchedEntries) deletedBookIds.add(entry.bookId);

  await clearRemovedHistoryAssets(params.pathHash, deletedBookIds, matchedEntries, targetUri);
  for (const id of deletedBookIds) await deleteCoverThumbnail(id).catch(() => {});
  await actions.recordHistoryDeletions(deletedBookIds, actions.now());
  actions.notifyHistoryRemoved();

  await actions.markProgressIndexDirty();
  await actions.flushIfDirty();
}

/**
 * Manually prunes unpinned history entries older than `maxAgeMs` (default 365 days),
 * recording deletion tombstones so pruned items propagate across devices cleanly.
 */
export async function pruneOldHistoryEntries(
  actions: HistoryMaintenance,
  maxAgeMs = 365 * 24 * 60 * 60 * 1000
): Promise<{ removedCount: number }> {
  const now = actions.now();
  const cutoff = now - Math.max(0, maxAgeMs);
  const [localBooks, localIdx] = await Promise.all([listBooks(), actions.getProgressIndex()]);

  const protectedBookIds = new Set<string>();
  for (const meta of localBooks) {
    if (meta.isPinned && meta.syncBookId) {
      protectedBookIds.add(meta.syncBookId);
    }
  }

  const removedIds = new Set<string>();
  const removedEntries: ProgressIndexEntry[] = [];
  for (const entry of localIdx) {
    if (!protectedBookIds.has(entry.bookId) && entry.t > 0 && entry.t < cutoff) {
      removedIds.add(entry.bookId);
      removedEntries.push(entry);
    }
  }

  if (removedIds.size === 0) {
    return { removedCount: 0 };
  }

  await clearPrunedCopies(actions, localBooks, removedIds);
  for (const entry of removedEntries) {
    await deleteCoverThumbnailForBook({
      bookId: entry.bookId,
      sourcePathKey: resolveCloudSourcePathKey({
        sourceId: entry.sourceId,
        sourceUri: entry.sourceUri,
      }),
    }).catch(() => {});
  }

  await actions.recordHistoryDeletions(removedIds, now);
  actions.notifyHistoryRemoved();

  await actions.markProgressIndexDirty();
  await actions.flushIfDirty();

  return { removedCount: removedIds.size };
}

async function clearRemovedHistoryAssets(
  pathHash: string | undefined,
  deletedBookIds: Set<string>,
  matchedEntries: ProgressIndexEntry[],
  targetUri?: string
) {
  const matchedSourcePathKey = await getRemovedBookSourceKey(pathHash, deletedBookIds);

  if (pathHash) {
    // Saved PDF passwords are device-local and leave with the history entry.
    forgetPdfPassword(pathHash);
    await deleteCoverThumbnail(pathHash).catch(() => {});
  }
  await forgetMatchedPasswords(deletedBookIds, targetUri);
  if (matchedSourcePathKey) {
    await deleteCoverThumbnailForBook({ sourcePathKey: matchedSourcePathKey }).catch(() => {});
  }
  for (const entry of matchedEntries) {
    const entrySourceKey = resolveCloudSourcePathKey({
      sourceId: entry.sourceId,
      sourceUri: entry.sourceUri,
    });
    if (entrySourceKey) {
      await deleteCoverThumbnailForBook({ sourcePathKey: entrySourceKey }).catch(() => {});
    }
  }
}

async function getRemovedBookSourceKey(pathHash: string | undefined, deletedBookIds: Set<string>) {
  let matchedSourcePathKey: string | undefined;
  if (pathHash) {
    const localMeta = await getBookMetadata(pathHash);
    if (localMeta) {
      if (deletedBookIds.size === 0) {
        const id =
          localMeta.syncBookId ??
          `bk_${(localMeta.contentHash || localMeta.pathHash).slice(0, 24)}`;
        deletedBookIds.add(id);
      }
      matchedSourcePathKey = resolveCloudSourcePathKey({
        sourceId: localMeta.sourceId,
        relativePath: localMeta.relativePath,
        sourceUri: localMeta.sourceUri,
      });
    }
  }

  return matchedSourcePathKey;
}

async function forgetMatchedPasswords(deletedBookIds: Set<string>, targetUri?: string) {
  // Local copies matched only by bookId/sourceUri also lose theirs.
  for (const meta of await listBooks().catch(() => [] as BookMetadata[])) {
    if (
      deletedBookIds.has(meta.syncBookId ?? '') ||
      deletedBookIds.has(`bk_${(meta.contentHash || meta.pathHash).slice(0, 24)}`) ||
      (targetUri && meta.sourceUri === targetUri)
    ) {
      forgetPdfPassword(meta.pathHash);
    }
  }
}

async function clearPrunedCopies(
  actions: HistoryMaintenance,
  localBooks: BookMetadata[],
  removedIds: Set<string>
) {
  // Also remove any unpinned cached local copy & cover thumbnail corresponding to pruned history entries
  for (const meta of localBooks) {
    if (meta.isPinned) continue;
    const fallbackId = meta.syncBookId ?? `bk_${(meta.contentHash || meta.pathHash).slice(0, 24)}`;
    if (removedIds.has(fallbackId)) {
      forgetPdfPassword(meta.pathHash);
      await removeBookPayload(meta.pathHash, actions.getFileStore());
      await deleteBookState(meta.pathHash);
      await deleteCoverThumbnailForBook({
        bookId: fallbackId,
        pathHash: meta.pathHash,
        sourcePathKey: resolveCloudSourcePathKey({
          sourceId: meta.sourceId,
          relativePath: meta.relativePath,
          sourceUri: meta.sourceUri,
        }),
      }).catch(() => {});
    }
  }
}
