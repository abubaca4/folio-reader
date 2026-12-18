import { getPlatform } from '@/platform';
import { getFolioDB, listBooks } from '@/storage/db';
import { CacheManager } from '@/storage/cacheManager';
import { loadDeviceSettings } from '@/storage/settingsStore';
import type { IngestResult } from '../core/contracts';

export async function releaseUnownedSource(opfsKey: string) {
  const db = await getFolioDB();
  if (!(await db.countFromIndex('books', 'by-opfsKey', opfsKey)))
    await getPlatform().fileStore.deleteFile(opfsKey);
}

export async function importStoredSource(
  source: { relativePath: string; opfsKey: string },
  ingest: () => Promise<IngestResult>
) {
  const cache = new CacheManager(getPlatform().fileStore);
  const outer = source.relativePath.split('::')[0];
  const books = await listBooks();
  const related = new Set(
    books.filter(
      (book) => book.relativePath.split('::')[0] === outer || book.opfsKey === source.opfsKey
    )
  );
  const keys = new Set([...related].map((book) => book.opfsKey).filter(Boolean));
  const protectedPathHashes = books
    .filter((book) => related.has(book) || keys.has(book.opfsKey))
    .map((book) => book.pathHash);
  const result = await cache.runWithQuotaRecovery(ingest, { protectedPathHashes });
  if (result.kind === 'book')
    await cache.enforceSoftLimit(
      loadDeviceSettings().cacheLimitPreset,
      result.metadata.pathHash,
      protectedPathHashes
    );
  return result;
}

export async function linkCurrentEdition(book: import('@/types/book').BookMetadata) {
  const db = await getFolioDB();
  const tx = db.transaction('books', 'readwrite');
  const saved = await tx.store.get(book.pathHash);
  if (
    !saved ||
    saved.cacheGeneration !== book.cacheGeneration ||
    saved.parserVersion !== book.parserVersion ||
    saved.opfsKey !== book.opfsKey
  ) {
    await tx.done;
    throw new DOMException('Cached book changed', 'AbortError');
  }
  const next = {
    ...saved,
    syncBookId: book.syncBookId,
    contentHash: book.contentHash,
    sourceUri: book.sourceUri,
  };
  await tx.store.put(next);
  await tx.done;
  return next;
}
