import type { ParseProgress } from '@/parsers';
import { releaseUnownedSource } from '@/parsers/import/localSource';
import { getPlatform } from '@/platform';
import {
  CacheManager,
  getBookMetadata,
  getPersistedProgressIndex,
  syncUpdatedBookCoverThumbnail,
} from '@/storage';
import { isSameCachedEdition } from '@/storage/replacement/commit';
import {
  type BookSourceProvider,
  type CloudFileEntry,
  stripLocalCloudCachePrefix,
} from '@/storage/providers';
import type { BookMetadata, BookStateRecord, ZipCodepage } from '@/types/book';
import type { ProgressIndexEntry } from './bookIdentity';
import {
  findCloudBookProgressMatch,
  newCloudBook,
  withRemoteVersionFields,
} from './replacement/cloudEdition';
import { upsertLocalProgressIndexForBook } from './localHistory';
import { downloadCloudFileResumable, type DownloadProgressInfo } from './resumableDownload';
import type { CloudSyncEngine } from './syncEngine';
import { stageBookReplacement, stageCloudBook } from './bookReplacement';
import { findRemoteSourceRefresh } from './replacement/remoteVersion';
import {
  linkCloudEdition,
  readCachedEdition,
  restoreCloudEditionState,
} from './replacement/openedEdition';
import {
  buildCloudSourcePathKey,
  getCloudBookCacheLocation,
  listCachedArchiveMembers,
  matchesCachedBook,
  readDownloadFallback,
  resolveSourceUri,
} from './replacement/cloudLocation';
export {
  buildCloudSourcePathKey,
  matchesCloudCachedAccount,
  mayMatchCloudBookByPath,
} from './replacement/cloudLocation';
export {
  handleUploadedCloudBookFile,
  refreshCachedCloudBookFromFile,
} from './replacement/uploadedEdition';
export { cacheCloudFolderBook, isCloudFolderBookCached } from './replacement/folderEdition';
export { hasRemoteBookVersionChanged } from './replacement/remoteVersion';

export interface OpenCloudBookOptions {
  sourceProvider: BookSourceProvider;
  entry: CloudFileEntry;
  zipCodepage?: ZipCodepage;
  pinAfterCache?: boolean;
  cacheOnly?: boolean;
  /** When true (e.g. opening cached book from LibraryView while online), probe `getFileMeta`. */
  checkRemoteUpdate?: boolean;
  /** An already selected member being reopened from Recent. */
  preferredMember?: BookMetadata;
  /** Member to extract when opening an uncached Recent entry. */
  archiveInnerPath?: string;
  syncEngine?: CloudSyncEngine | null;
  onProgress?: (progress: ParseProgress) => void;
  onDownloadProgress?: (info: DownloadProgressInfo) => void;
  signal?: AbortSignal;
}

interface CloudBookResult {
  kind: 'book';
  metadata: BookMetadata;
  state?: BookStateRecord;
  fromCache: boolean;
  updatedFromCloud?: boolean;
}

interface CloudArchiveMemberChoice {
  entry: import('@/parsers').ZipBookEntry;
  onProgress?: (progress: ParseProgress) => void;
  signal?: AbortSignal;
}

export type OpenCloudBookResult =
  | CloudBookResult
  | {
      kind: 'archive-directory';
      selectMember: (choice: CloudArchiveMemberChoice) => Promise<CloudBookResult>;
      release: () => Promise<void>;
      opfsKey: string;
      archivePath: string;
      archiveName: string;
      entries: import('@/parsers').ZipBookEntry[];
    };

/**
 * Streams a remote book from a `BookSourceProvider` into OPFS via chunked HTTP `Range`
 * + `.part` resumable downloads, parses it in the Worker, computes sampled `contentHash`,
 * matches/restores remote `ReadingAnchor`, bookmarks, and state directly from `progress-index.json.gz`,
 * and optionally pins it offline. If already cached locally, returns immediately without re-downloading.
 */
export async function openOrCacheCloudBook(
  options: OpenCloudBookOptions
): Promise<OpenCloudBookResult> {
  const { sourceProvider, entry } = options;
  const fileStore = getPlatform().fileStore;
  const cache = new CacheManager(fileStore);
  const cleanRemotePath = stripLocalCloudCachePrefix(entry.relativePath);
  const sourceUri = resolveSourceUri(sourceProvider, cleanRemotePath);
  const validateSource = () => resolveSourceUri(sourceProvider, cleanRemotePath) === sourceUri;
  const sourcePathKey = buildCloudSourcePathKey(sourceProvider, cleanRemotePath);
  const location = await getCloudBookCacheLocation(
    sourceProvider,
    cleanRemotePath,
    options.archiveInnerPath,
    options.preferredMember
  );
  const session: CloudBookOpenSession = {
    fileStore,
    cache,
    cleanRemotePath,
    sourcePathKey,
    sourceUri,
    validateSource,
    location,
  };
  return location.existingMeta
    ? openCachedCloudBook(options, session)
    : openNewCloudBook(options, session);
}

interface CloudBookOpenSession {
  fileStore: ReturnType<typeof getPlatform>['fileStore'];
  cache: CacheManager;
  cleanRemotePath: string;
  sourcePathKey: string;
  sourceUri: string;
  validateSource: () => boolean;
  location: Awaited<ReturnType<typeof getCloudBookCacheLocation>>;
  downloadedEntry?: CloudFileEntry;
}

async function fetchCloudEdition(
  options: OpenCloudBookOptions,
  session: CloudBookOpenSession,
  remoteEntry: CloudFileEntry,
  finalOpfsKey: string,
  protectedPathHashes: readonly string[]
) {
  const { sourceProvider, signal, onProgress, onDownloadProgress } = options;
  const { fileStore, validateSource, cleanRemotePath } = session;
  const download = await downloadCloudFileResumable({
    protectedPathHashes,
    validateSource,
    sourceProvider,
    entry: { ...remoteEntry, relativePath: cleanRemotePath },
    finalOpfsKey,
    fileStore,
    signal,
    onProgress: (info) => {
      onDownloadProgress?.(info);
      onProgress?.({ stage: 'reading', percent: Math.min(20, Math.round(info.percent * 0.2)) });
    },
  });
  session.downloadedEntry = {
    ...remoteEntry,
    size: download.totalBytes,
    eTag: download.eTag ?? download.rev ?? remoteEntry.eTag,
    mtime: download.lastModified ?? remoteEntry.mtime,
  };
}
async function openCachedCloudBook(
  options: OpenCloudBookOptions,
  session: CloudBookOpenSession
): Promise<CloudBookResult> {
  const {
    sourceProvider,
    entry,
    pinAfterCache,
    zipCodepage = 'auto',
    signal,
    cacheOnly,
    syncEngine,
    onProgress,
  } = options;
  const { cache, fileStore, cleanRemotePath, validateSource, location } = session;
  const { expectedPathHash } = location;
  let latestMeta = requireOpenCloudEdition(
    await getBookMetadata(expectedPathHash),
    options,
    session
  );
  if (pinAfterCache)
    latestMeta = await pinCloudEdition(
      cache,
      latestMeta,
      () => validateSource() && !signal?.aborted
    );

  const effectiveEntry = await findRemoteSourceRefresh(
    sourceProvider,
    latestMeta,
    entry,
    cleanRemotePath,
    options.checkRemoteUpdate
  );
  if (!effectiveEntry) {
    const cached = await readCachedEdition(expectedPathHash);
    const metadata = requireOpenCloudEdition(cached?.metadata, options, session);
    return { kind: 'book', ...cached, metadata, fromCache: true };
  }

  onProgress?.({ stage: 'reading', percent: 2 });
  if (!cacheOnly && latestMeta.format === 'txt') await syncEngine?.getCachedOrLoadProgressIndex();
  const staged = await stageBookReplacement({
    book: latestMeta,
    fileStore,
    fileName: effectiveEntry.name,
    interactiveText: latestMeta.format === 'txt',
    zipCodepage,
    signal,
    onProgress,
    validateSource,
    archiveInnerPath: options.archiveInnerPath,
    write: (finalOpfsKey, protectedPaths) =>
      fetchCloudEdition(options, session, effectiveEntry, finalOpfsKey, protectedPaths),
  }).catch((error) =>
    readDownloadFallback(error, {
      pathHash: expectedPathHash,
      downloaded: Boolean(session.downloadedEntry),
      sourceProvider,
      validateSource,
      signal,
      fileStore,
    })
  );
  if ('fallback' in staged)
    return {
      kind: 'book',
      ...staged.fallback,
      fromCache: true,
    };

  return publishRefreshedCloudBook(options, session, staged, effectiveEntry, latestMeta);
}

async function publishRefreshedCloudBook(
  options: OpenCloudBookOptions,
  session: CloudBookOpenSession,
  staged: Awaited<ReturnType<typeof stageBookReplacement>>,
  effectiveEntry: CloudFileEntry,
  latestMeta: BookMetadata
): Promise<CloudBookResult> {
  const { sourceProvider, cacheOnly, syncEngine } = options;
  const { sourceUri, sourcePathKey, validateSource, downloadedEntry } = session;
  let replacement: Awaited<ReturnType<typeof staged.commit>>;
  try {
    replacement = await staged.commit((parsed, current) =>
      withRemoteVersionFields(parsed, sourceProvider, downloadedEntry ?? effectiveEntry, {
        sourceUri,
        contentHash: staged.contentHash,
        syncBookId: current.syncBookId,
      })
    );
  } finally {
    await staged.discard();
  }

  const { metadata: updatedMeta } = replacement;
  if (!validateSource()) throw new DOMException('Cloud account changed', 'AbortError');
  if (!cacheOnly) await upsertLocalProgressIndexForBook(updatedMeta).catch(() => {});
  await syncUpdatedBookCoverThumbnail({
    meta: updatedMeta,
    prevMeta: latestMeta,
    sourcePathKey,
  }).catch(() => {});
  if (!cacheOnly && validateSource())
    await syncEngine?.markBookStateDirty(updatedMeta.pathHash).catch(() => {});
  const current = await readCachedEdition(updatedMeta.pathHash);
  if (!current || !validateSource()) throw new DOMException('Cached book changed', 'AbortError');
  const updatedFromCloud = isSameCachedEdition(updatedMeta, current.metadata);
  return { kind: 'book', ...current, fromCache: !updatedFromCloud, updatedFromCloud };
}

function requireOpenCloudEdition(
  metadata: BookMetadata | null | undefined,
  options: OpenCloudBookOptions,
  session: CloudBookOpenSession
): BookMetadata {
  if (
    !metadata ||
    !session.validateSource() ||
    !matchesCachedBook(options.sourceProvider, metadata)
  ) {
    throw new DOMException('Cached book changed', 'AbortError');
  }
  return metadata;
}

async function openNewCloudBook(
  options: OpenCloudBookOptions,
  session: CloudBookOpenSession
): Promise<OpenCloudBookResult> {
  const {
    sourceProvider,
    entry,
    pinAfterCache,
    zipCodepage = 'auto',
    signal,
    cacheOnly,
    syncEngine,
    onProgress,
  } = options;
  const { cache, fileStore, cleanRemotePath, validateSource, sourceUri, location } = session;
  onProgress?.({ stage: 'reading', percent: 2 });
  if (!cacheOnly && /\.(txt|zip)$/i.test(entry.name))
    await syncEngine?.getCachedOrLoadProgressIndex();
  if (pinAfterCache) await cache.ensurePersistentStorage();
  const priorMembers =
    !options.archiveInnerPath && /\.zip$/i.test(entry.name)
      ? await listCachedArchiveMembers(sourceProvider, cleanRemotePath)
      : [];
  const stageOptions = {
    fileStore,
    zipCodepage,
    interactiveText: true,
    validateSource,
    fileName: entry.name,
  };
  const staged = await stageCloudBook({
    ...stageOptions,
    book: newCloudBook(location, entry, cacheOnly, pinAfterCache),
    write: (finalOpfsKey, protectedPaths) =>
      fetchCloudEdition(options, session, entry, finalOpfsKey, protectedPaths),
    signal,
    archiveInnerPath: options.archiveInnerPath,
    allowArchiveDirectory: true,
    createIfMissing: true,
    onProgress,
  });
  const publish = (
    candidate: Awaited<ReturnType<typeof stageBookReplacement>>,
    existing?: BookMetadata
  ) =>
    publishDownloadedEdition(
      candidate,
      options,
      session.downloadedEntry ?? entry,
      sourceUri,
      validateSource,
      existing
    );
  if (staged.kind === 'book') return publish(staged);
  return {
    ...staged,
    ...retainArchiveSource(staged.opfsKey, async (choice) => {
      if (!validateSource()) throw new DOMException('Cloud account changed', 'AbortError');
      const member = await getCloudBookCacheLocation(
        sourceProvider,
        cleanRemotePath,
        choice.entry.decodedPath
      );
      const prior = priorMembers.find(
        (book) =>
          book.pathHash === member.expectedPathHash ||
          book.archiveInnerPath === choice.entry.decodedPath
      );
      if (prior ? !isSameCachedEdition(prior, member.existingMeta) : member.existingMeta)
        throw new DOMException('Cached book changed', 'AbortError');
      const candidate = await stageBookReplacement({
        ...stageOptions,
        book: member.existingMeta ?? newCloudBook(member, entry, cacheOnly, pinAfterCache),
        borrowedKey: staged.opfsKey,
        archiveInnerPath: choice.entry.decodedPath,
        archiveEntryIndex: choice.entry.entryIndex,
        signal: choice.signal,
        onProgress: choice.onProgress,
        createIfMissing: !member.existingMeta,
      });
      const result = await publish(candidate, member.existingMeta);
      if (pinAfterCache)
        result.metadata = await pinCloudEdition(
          cache,
          result.metadata,
          () => validateSource() && !choice.signal?.aborted
        );
      return result;
    }),
  };
}

async function pinCloudEdition(
  cache: CacheManager,
  metadata: BookMetadata,
  validateSource: () => boolean
) {
  if (metadata.isPinned) return metadata;
  await cache.ensurePersistentStorage().catch(() => false);
  return linkCloudEdition(metadata, validateSource, (current) => ({ ...current, isPinned: true }));
}

function retainArchiveSource(
  opfsKey: string,
  select: (choice: CloudArchiveMemberChoice) => Promise<CloudBookResult>
) {
  let released = false;
  const active = new Set<Promise<CloudBookResult>>();
  return {
    async release() {
      released = true;
      await Promise.allSettled(active);
      await releaseUnownedSource(opfsKey);
    },
    async selectMember(choice: CloudArchiveMemberChoice) {
      if (released) throw new DOMException('Archive picker closed', 'AbortError');
      const job = select(choice);
      active.add(job);
      try {
        return await job;
      } finally {
        active.delete(job);
      }
    },
  };
}

async function publishDownloadedEdition(
  staged: Awaited<ReturnType<typeof stageBookReplacement>>,
  { cacheOnly, sourceProvider, syncEngine }: OpenCloudBookOptions,
  entry: CloudFileEntry,
  sourceUri: string,
  validateSource: () => boolean,
  existing?: BookMetadata
): Promise<CloudBookResult> {
  try {
    const matched = existing?.syncBookId
      ? undefined
      : findCloudBookProgressMatch(
          syncEngine && !cacheOnly
            ? await syncEngine.getCachedOrLoadProgressIndex()
            : await getPersistedProgressIndex(),
          sourceProvider,
          entry,
          staged.metadata,
          staged.contentHash ?? '',
          sourceUri
        )?.entry;
    const { metadata: meta } = await staged.commit(
      (parsed, current) =>
        withRemoteVersionFields(parsed, sourceProvider, entry, {
          sourceUri,
          syncBookId: current.syncBookId ?? matched?.bookId,
        }),
      existing ? undefined : matched
    );
    if (!cacheOnly) await recordCloudOpen(meta, syncEngine, matched);
    const current = await readCachedEdition(meta.pathHash);
    if (!current || !validateSource()) throw new DOMException('Cached book changed', 'AbortError');
    return { kind: 'book', ...current, fromCache: !isSameCachedEdition(meta, current.metadata) };
  } finally {
    await staged.discard();
  }
}

async function recordCloudOpen(
  meta: BookMetadata,
  syncEngine?: CloudSyncEngine | null,
  matched?: ProgressIndexEntry
) {
  if (syncEngine && matched) {
    await syncEngine.pullOpenedBookState(meta, 0).catch(() => {});
    await restoreCloudEditionState(meta);
  }
  await upsertLocalProgressIndexForBook(meta).catch(() => {});
  if (meta.textEncodingUpdatedAt) await syncEngine?.markProgressIndexDirty().catch(() => {});
}
