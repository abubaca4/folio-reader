import { getPlatform } from '@/platform';
import { getPersistedProgressIndex, syncUpdatedBookCoverThumbnail } from '@/storage';
import type { BookSourceProvider, CloudFileEntry } from '@/storage/providers';
import type { ZipCodepage } from '@/types/book';
import { stageBookReplacement } from '../bookReplacement';
import { findCloudBookProgressMatch, newCloudBook, withRemoteVersionFields } from './cloudEdition';
import {
  buildCloudSourcePathKey,
  getCloudBookCacheLocation,
  resolveSourceUri,
} from './cloudLocation';
import { isCachedRemoteEdition } from './remoteVersion';

export async function isCloudFolderBookCached(
  sourceProvider: BookSourceProvider,
  entry: CloudFileEntry
) {
  const sourceUri = resolveSourceUri(sourceProvider, entry.relativePath);
  const { existingMeta } = await getCloudBookCacheLocation(sourceProvider, entry.relativePath);
  return Boolean(
    (await isCachedRemoteEdition(existingMeta, entry, getPlatform().fileStore)) &&
    resolveSourceUri(sourceProvider, entry.relativePath) === sourceUri
  );
}

/** Stage a folder download item while leaving the existing copy and other books intact. */
export async function cacheCloudFolderBook(
  sourceProvider: BookSourceProvider,
  entry: CloudFileEntry,
  zipCodepage: ZipCodepage,
  signal: AbortSignal,
  byteLimit: number,
  validateFolder?: () => boolean
): Promise<'downloaded' | 'cached'> {
  const platform = getPlatform();
  const sourceUri = resolveSourceUri(sourceProvider, entry.relativePath);
  const sourcePathKey = buildCloudSourcePathKey(sourceProvider, entry.relativePath);
  const validateSource = () =>
    validateFolder?.() !== false &&
    resolveSourceUri(sourceProvider, entry.relativePath) === sourceUri;
  const location = await getCloudBookCacheLocation(sourceProvider, entry.relativePath);
  const existing = location.existingMeta;
  const cached = await isCachedRemoteEdition(existing, entry, platform.fileStore);
  signal.throwIfAborted();
  if (!validateSource()) throw new DOMException('Cloud account changed', 'AbortError');
  if (cached) return 'cached';
  if (entry.size > byteLimit || byteLimit <= 0)
    throw new DOMException('Cache is full', 'QuotaExceededError');
  const staged = await stageBookReplacement({
    book: existing ?? newCloudBook(location, entry, true),
    fileStore: platform.fileStore,
    fileName: entry.name,
    zipCodepage,
    signal,
    batch: true,
    validateSource,
    createIfMissing: !existing,
    write: async (key) => {
      signal.throwIfAborted();
      const stream = await sourceProvider.downloadFileStream(entry.relativePath, signal);
      let bytes = 0;
      await platform.fileStore.writeFromStream(
        key,
        stream.pipeThrough(
          new TransformStream<Uint8Array, Uint8Array>({
            transform(chunk, controller) {
              signal.throwIfAborted();
              bytes += chunk.byteLength;
              if (bytes > byteLimit) throw new DOMException('Cache is full', 'QuotaExceededError');
              controller.enqueue(chunk);
            },
          }),
          { signal }
        )
      );
    },
  });
  try {
    const matched = !existing
      ? findCloudBookProgressMatch(
          await getPersistedProgressIndex(),
          sourceProvider,
          entry,
          staged.metadata,
          staged.contentHash ?? '',
          sourceUri
        )?.entry
      : undefined;
    const { metadata: updated } = await staged.commit(
      (parsed, current) =>
        withRemoteVersionFields(parsed, sourceProvider, entry, {
          sourceUri,
          contentHash: staged.contentHash,
          syncBookId: current.syncBookId ?? matched?.bookId,
        }),
      matched
    );
    if (validateSource())
      await syncUpdatedBookCoverThumbnail({
        meta: updated,
        prevMeta: existing,
        sourcePathKey,
      }).catch(() => {});
    return 'downloaded';
  } finally {
    await staged.discard();
  }
}
