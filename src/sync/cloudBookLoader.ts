import type { ParseProgress } from '@/parsers';
import { importBookStream } from '@/parsers/parserClient';
import { getPlatform } from '@/platform';
import { resolveChapterIndexForAnchor } from '@/reader/anchor';
import {
  CacheManager,
  getBookMetadata,
  getBookState,
  putBookMetadata,
  putBookState,
} from '@/storage';
import {
  type BookSourceProvider,
  type CloudFileEntry,
  formatSourceUri,
  stripLocalCloudCachePrefix,
} from '@/storage/providers';
import { DropboxProvider } from '@/storage/dropbox/DropboxProvider';
import type { BookMetadata, BookStateRecord, ZipCodepage } from '@/types/book';
import { computePathHash } from '@/utils/pathHash';
import { computeSampledContentHash, matchBookIdentity } from './bookIdentity';
import { upsertLocalProgressIndexForBook } from './localHistory';
import type { CloudSyncEngine } from './syncEngine';

export interface OpenCloudBookOptions {
  sourceProvider: BookSourceProvider;
  entry: CloudFileEntry;
  zipCodepage?: ZipCodepage;
  pinAfterCache?: boolean;
  syncEngine?: CloudSyncEngine | null;
  onProgress?: (progress: ParseProgress) => void;
  signal?: AbortSignal;
}

export type OpenCloudBookResult =
  | {
      kind: 'book';
      metadata: BookMetadata;
      state?: BookStateRecord;
      fromCache: boolean;
    }
  | {
      kind: 'archive-directory';
      opfsKey: string;
      archivePath: string;
      archiveName: string;
      entries: import('@/parsers').ZipBookEntry[];
    };

function buildCloudRelativePath(sourceId: string, remotePath: string): string {
  const cleanRemote = remotePath.replace(/^\/+/, '');
  return `cloud/${sourceId}/${cleanRemote}`;
}

function resolveSourceUri(provider: BookSourceProvider, remotePath: string): string {
  const accountLabel =
    provider instanceof DropboxProvider ? provider.getAccountLabel() : undefined;
  return formatSourceUri({
    accountLabel,
    providerType: provider.providerType,
    relativePath: remotePath,
  });
}

/**
 * Streams a remote book from a `BookSourceProvider` into OPFS, parses it in the Worker,
 * computes sampled `contentHash`, matches/restores any remote `ReadingAnchor`, bookmarks, and
 * state directly from `progress-index.json.gz`, and optionally pins it offline.
 * If already cached locally, returns immediately without re-downloading.
 */
export async function openOrCacheCloudBook(
  options: OpenCloudBookOptions
): Promise<OpenCloudBookResult> {
  const { sourceProvider, entry, zipCodepage = 'auto', pinAfterCache, syncEngine, onProgress, signal } =
    options;
  const cache = new CacheManager();
  const cleanRemotePath = stripLocalCloudCachePrefix(entry.relativePath);
  const localRelPath = buildCloudRelativePath(sourceProvider.sourceId, cleanRemotePath);
  const expectedPathHash = await computePathHash(localRelPath);

  const existingMeta = await getBookMetadata(expectedPathHash);
  if (existingMeta) {
    if (pinAfterCache && !existingMeta.isPinned) {
      await cache.setPinned(existingMeta.pathHash, true);
    }
    const latestMeta = (await getBookMetadata(expectedPathHash)) ?? existingMeta;
    const existingState = await getBookState(expectedPathHash);
    return { kind: 'book', metadata: latestMeta, state: existingState, fromCache: true };
  }

  onProgress?.({ stage: 'reading', percent: 2 });
  const stream = await sourceProvider.downloadFileStream(cleanRemotePath, signal);
  const ingestRes = await importBookStream({
    relativePath: localRelPath,
    fileName: entry.name,
    stream,
    totalSizeHint: entry.size,
    zipCodepage,
    onProgress,
  });

  if (ingestRes.kind === 'archive-directory') {
    return {
      kind: 'archive-directory',
      opfsKey: ingestRes.opfsKey,
      archivePath: ingestRes.archivePath,
      archiveName: ingestRes.archiveName,
      entries: ingestRes.entries,
    };
  }

  let meta = ingestRes.metadata;
  const sourceUri = resolveSourceUri(sourceProvider, cleanRemotePath);

  let contentHash = meta.contentHash ?? '';
  if (!contentHash && meta.opfsKey) {
    try {
      const blob = await getPlatform().fileStore.getFile(meta.opfsKey);
      if (blob) {
        contentHash = await computeSampledContentHash(blob);
      }
    } catch {
      // Ignore hash computation fallback errors.
    }
  }

  let matchedBookId: string | undefined;
  let matchedIndexEntry: import('./bookIdentity').ProgressIndexEntry | undefined;
  let restoredState: BookStateRecord | undefined;

  if (syncEngine) {
    const progressIdx = await syncEngine.getCachedOrLoadProgressIndex();
    const match = matchBookIdentity(progressIdx, {
      contentHash: contentHash || undefined,
      providerHash: entry.providerHash,
      providerHashKey: sourceProvider.sourceId,
      pathOrUri: sourceUri,
      fileName: entry.name,
      title: meta.title,
      author: meta.authors[0],
    });
    if (match) {
      matchedBookId = match.entry.bookId;
      matchedIndexEntry = match.entry;
    }
  }

  meta = {
    ...meta,
    sourceId: sourceProvider.sourceId,
    sourceUri,
    contentHash: contentHash || meta.contentHash,
    providerHash: entry.providerHash,
    remoteEtag: entry.eTag,
    remoteSize: entry.size,
    remoteMtime: entry.mtime,
    syncBookId: matchedBookId ?? meta.syncBookId,
  };
  if (pinAfterCache) {
    meta.isPinned = true;
    await cache.ensurePersistentStorage();
  }
  await putBookMetadata(meta);

  if (syncEngine && matchedBookId) {
    try {
      const pullRes = await syncEngine.pullOpenedBookState(meta, 0);
      if (pullRes.outcome === 'remote-adopted') {
        const adopted = pullRes.state;
        if (adopted.anchor) {
          const resolvedCh = resolveChapterIndexForAnchor(meta, adopted.anchor);
          if (resolvedCh !== adopted.anchor.chapterIndex) {
            restoredState = {
              ...adopted,
              anchor: { ...adopted.anchor, chapterIndex: resolvedCh },
            };
            await putBookState(restoredState);
          } else {
            restoredState = adopted;
          }
        } else {
          restoredState = adopted;
        }
      } else if (pullRes.outcome === 'skipped' && matchedIndexEntry && (matchedIndexEntry.anchor || matchedIndexEntry.p > 0 || matchedIndexEntry.bookmarks?.length)) {
        const resolvedAnchor = matchedIndexEntry.anchor
          ? {
              ...matchedIndexEntry.anchor,
              chapterIndex: resolveChapterIndexForAnchor(meta, matchedIndexEntry.anchor),
            }
          : undefined;
        restoredState = {
          pathHash: meta.pathHash,
          updatedAt: matchedIndexEntry.t,
          percent: matchedIndexEntry.p,
          anchor: resolvedAnchor,
          bookmarks: matchedIndexEntry.bookmarks,
          syncBookId: matchedBookId,
          perBookOverrides: matchedIndexEntry.perBookOverrides,
        };
        await putBookState(restoredState);
      } else {
        restoredState = await getBookState(meta.pathHash);
      }
    } catch {
      restoredState = await getBookState(meta.pathHash);
    }
  } else {
    restoredState = await getBookState(meta.pathHash);
  }

  await upsertLocalProgressIndexForBook(meta, restoredState).catch(() => {});

  return {
    kind: 'book',
    metadata: meta,
    state: restoredState,
    fromCache: false,
  };
}
