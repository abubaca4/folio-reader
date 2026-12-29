import { inferBookFormatFromFileName } from '@/parsers/registry';
import type { BookSourceProvider, CloudFileEntry } from '@/storage/providers';
import type { BookMetadata } from '@/types/book';
import { matchBookIdentity, type ProgressIndexEntry } from '../bookIdentity';
import { mayMatchCloudBookByPath } from './cloudLocation';

export function findCloudBookProgressMatch(
  progress: readonly ProgressIndexEntry[],
  provider: BookSourceProvider,
  entry: CloudFileEntry,
  meta: BookMetadata,
  contentHash: string,
  sourceUri: string
) {
  return matchBookIdentity(
    progress.filter(
      (item) =>
        (contentHash && item.contentHash.trim().toLowerCase() === contentHash) ||
        mayMatchCloudBookByPath(provider, item)
    ),
    {
      contentHash: contentHash || undefined,
      providerHash: entry.providerHash,
      providerHashKey: provider.sourceId,
      pathOrUri: sourceUri,
      fileName: meta.archiveInnerPath ? meta.fileName : entry.name,
      archiveInnerPath: meta.archiveInnerPath,
      title: meta.title,
      author: meta.authors[0],
    }
  );
}

export function newCloudBook(
  location: { localRelPath: string; expectedPathHash: string },
  entry: CloudFileEntry,
  cacheOnly?: boolean,
  pinAfterCache?: boolean
): BookMetadata {
  const addedAt = Date.now();
  return {
    pathHash: location.expectedPathHash,
    relativePath: location.localRelPath,
    fileName: entry.name,
    format: inferBookFormatFromFileName(entry.name) ?? 'fb2',
    title: entry.name,
    authors: [],
    genres: [],
    toc: [],
    fileSize: entry.size,
    chapterCount: 0,
    totalChars: 0,
    isPinned: Boolean(pinAfterCache),
    lastOpenedAt: cacheOnly ? 0 : addedAt,
    addedAt,
    cachedWithoutReading: cacheOnly,
  };
}

export function withRemoteVersionFields(
  meta: BookMetadata,
  provider: BookSourceProvider,
  entry: Pick<CloudFileEntry, 'eTag' | 'size' | 'mtime' | 'providerHash'>,
  extras?: { sourceUri?: string; contentHash?: string; syncBookId?: string; isPinned?: boolean }
): BookMetadata {
  return {
    ...meta,
    sourceId: provider.sourceId,
    ...(extras?.sourceUri !== undefined ? { sourceUri: extras.sourceUri } : {}),
    ...(extras?.contentHash !== undefined ? { contentHash: extras.contentHash } : {}),
    ...(extras?.syncBookId !== undefined ? { syncBookId: extras.syncBookId } : {}),
    ...(extras?.isPinned !== undefined ? { isPinned: extras.isPinned } : {}),
    providerHash: entry.providerHash ?? meta.providerHash,
    remoteEtag: entry.eTag,
    ...(provider.providerType === 'dropbox' && entry.eTag ? { remoteRev: entry.eTag } : {}),
    remoteSize: entry.size,
    remoteMtime: entry.mtime,
    remoteLastModified: entry.mtime,
  };
}
