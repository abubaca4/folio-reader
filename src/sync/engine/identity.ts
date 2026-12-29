import type { LocalFileStore } from '@/platform/types';
import { getFolioDB } from '@/storage/db';
import { isSameCachedEdition } from '@/storage/replacement/commit';
import type { BookMetadata } from '@/types/book';
import type { ProgressIndexEntry } from '../bookIdentity';
import {
  buildCleanSourceUri,
  hasLocalIdentityChanged,
  readLocalContentHash,
  resolveLocalHistoryId,
} from '../localHistory';

export async function resolveBookSyncIdentity(
  fileStore: LocalFileStore,
  meta: BookMetadata,
  remoteIndex: readonly ProgressIndexEntry[]
): Promise<{ bookId: string; contentHash: string; updatedMeta: BookMetadata }> {
  const contentHash = await readLocalContentHash(meta, fileStore);
  const sourceUri = buildCleanSourceUri(meta);
  const { bookId } = resolveLocalHistoryId(remoteIndex, meta, contentHash, sourceUri);
  if (hasLocalIdentityChanged(meta, bookId, contentHash, sourceUri)) {
    // Re-read latest metadata before writing so concurrent user mutations (e.g. pinning or deletion)
    // that happened while background sync was awaiting I/O are never clobbered or resurrected.
    const tx = (await getFolioDB()).transaction('books', 'readwrite');
    const latestMeta = await tx.store.get(meta.pathHash);
    if (!isSameCachedEdition(meta, latestMeta)) {
      return { bookId, contentHash, updatedMeta: meta };
    }
    const latestContentHash =
      latestMeta.format === 'txt' && latestMeta.contentHash ? latestMeta.contentHash : contentHash;
    const updatedMeta: BookMetadata = {
      ...latestMeta,
      // Respect a syncBookId changed concurrently after our snapshot, but
      // adopt the resolved bookId (e.g. tier-1 hash winner) over the snapshot's.
      syncBookId:
        latestMeta.syncBookId && latestMeta.syncBookId !== meta.syncBookId
          ? latestMeta.syncBookId
          : bookId,
      contentHash: latestContentHash || latestMeta.contentHash,
      sourceUri: buildCleanSourceUri(latestMeta),
    };
    await tx.store.put(updatedMeta);
    await tx.done;
    return { bookId: updatedMeta.syncBookId!, contentHash: latestContentHash, updatedMeta };
  }

  return { bookId, contentHash, updatedMeta: meta };
}
