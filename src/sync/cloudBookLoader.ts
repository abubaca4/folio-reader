import type { ParseProgress } from '@/parsers';
import { inferBookFormatFromFileName } from '@/parsers/registry';
import { BookParseError } from '@/parsers/bookParseError';
import { importBookFromOpfsFile } from '@/parsers/parserClient';
import { releaseUnownedSource } from '@/parsers/import/localSource';
import { getPlatform } from '@/platform';
import {
  CacheManager,
  deleteCoverThumbnailForBook,
  deleteCoverThumbnailsBySourcePathKey,
  ensureCoverThumbnailFromBlob,
  getAsset,
  deleteBookContentData,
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
import {
  computeSampledContentHash,
  matchBookIdentity,
  matchRemoteEntryProgress,
  type ProgressIndexEntry,
} from './bookIdentity';
import { upsertLocalProgressIndexForBook } from './localHistory';
import {
  blobToReadableStream,
  downloadCloudFileResumable,
  type DownloadProgressInfo,
} from './resumableDownload';
import type { CloudSyncEngine } from './syncEngine';
import { stageBookReplacement, stageCloudBook } from './bookReplacement';
import { hasRemoteBookVersionChanged } from './replacement/remoteVersion';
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
  matchesCloudCachedAccount,
  mayMatchCloudBookByPath,
  resolveSourceUri,
} from './replacement/cloudLocation';
export {
  buildCloudSourcePathKey,
  matchesCloudCachedAccount,
  mayMatchCloudBookByPath,
} from './replacement/cloudLocation';
export { hasRemoteBookVersionChanged } from './replacement/remoteVersion';

async function parseDownloadedBook(options: Parameters<typeof importBookFromOpfsFile>[0]) {
  try {
    return await importBookFromOpfsFile(options);
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') throw error;
    throw new BookParseError(options.fileName, error);
  }
}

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

export async function isCloudFolderBookCached(
  sourceProvider: BookSourceProvider,
  entry: CloudFileEntry
) {
  const sourceUri = resolveSourceUri(sourceProvider, entry.relativePath);
  const { existingMeta } = await getCloudBookCacheLocation(sourceProvider, entry.relativePath);
  return Boolean(
    existingMeta?.opfsKey &&
    !hasRemoteBookVersionChanged(existingMeta, entry) &&
    (await getPlatform().fileStore.exists(existingMeta.opfsKey)) &&
    resolveSourceUri(sourceProvider, entry.relativePath) === sourceUri
  );
}

function findCloudBookProgressMatch(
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
  const cached =
    existing?.opfsKey &&
    (await platform.fileStore.exists(existing.opfsKey)) &&
    !hasRemoteBookVersionChanged(existing, entry);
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

function newCloudBook(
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

function withRemoteVersionFields(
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

/**
 * Immediately refreshes a locally cached book after THIS client replaces its cloud file via
 * `uploadFile`, writing the uploaded `File` into OPFS cleanly (no duplicate download), resolving
 * the saved `ReadingAnchor` against the parsed chapters, recalculating `%` and `fileSize` in
 * IndexedDB + `progressIndex`, and updating the persisted cover thumbnail.
 */
export async function refreshCachedCloudBookFromFile(params: {
  sourceProvider: BookSourceProvider;
  entry: CloudFileEntry;
  file: File;
  existingMeta: BookMetadata;
  zipCodepage?: ZipCodepage;
  createIfMissing?: boolean;
  syncEngine?: CloudSyncEngine | null;
  fallbackProgressEntry?: ProgressIndexEntry;
  validateSource?: () => boolean;
}): Promise<{ metadata: BookMetadata; state?: BookStateRecord } | null> {
  const {
    sourceProvider,
    entry,
    file,
    existingMeta,
    zipCodepage = 'auto',
    createIfMissing,
    syncEngine,
    fallbackProgressEntry,
    validateSource,
  } = params;
  if (!matchesCachedBook(sourceProvider, existingMeta) || validateSource?.() === false) return null;
  const platform = getPlatform();
  const cleanRemotePath = stripLocalCloudCachePrefix(entry.relativePath);
  const sourcePathKey = buildCloudSourcePathKey(sourceProvider, cleanRemotePath);
  const sourceUri = resolveSourceUri(sourceProvider, cleanRemotePath);

  const staged = await stageBookReplacement({
    book: existingMeta,
    fileStore: platform.fileStore,
    write: (key) => platform.fileStore.writeFromStream(key, blobToReadableStream(file)),
    fileName: entry.name,
    zipCodepage,
    createIfMissing,
    fallbackProgressEntry,
    validateSource: () =>
      validateSource?.() !== false &&
      resolveSourceUri(sourceProvider, cleanRemotePath) === sourceUri,
  });
  let replacement: Awaited<ReturnType<typeof staged.commit>>;
  try {
    replacement = await staged.commit((parsed, current) =>
      withRemoteVersionFields(parsed, sourceProvider, entry, {
        sourceUri,
        contentHash: staged.contentHash,
        syncBookId: current.syncBookId ?? fallbackProgressEntry?.bookId,
      })
    );
  } finally {
    await staged.discard();
  }

  const { metadata: updatedMeta } = replacement;
  await upsertLocalProgressIndexForBook(updatedMeta).catch(() => {});

  let fallbackCoverBlob: Blob | null = null;
  if (!updatedMeta.coverAssetId) {
    const { extractCoverBlobFromFile } = await import('@/parsers/coverExtractor');
    fallbackCoverBlob = await extractCoverBlobFromFile(file, zipCodepage).catch(() => null);
  }
  await syncUpdatedBookCoverThumbnail({
    meta: updatedMeta,
    prevMeta: existingMeta,
    sourcePathKey,
    fallbackCoverBlob,
  }).catch(() => {});

  if (syncEngine) {
    await syncEngine.markBookStateDirty(updatedMeta.pathHash).catch(() => {});
  }
  return replacement;
}

/**
 * Handles post-upload local processing in `CloudBrowserView` for any supported book file:
 * - If an existing cached book OR `progressIndex` reading history entry matches `(account, path)`,
 *   parses the uploaded `File` in the background parser worker, resolves its saved anchor/% and
 *   updates `BookState` + `progressIndex` + cached metadata + cover thumbnail.
 * - For brand-new uploaded books with no history/cache yet, extracts only the cover image directly
 *   from the already-local `File` and caches its downscaled WebP/JPEG thumbnail in `coverThumbnails`.
 */
export async function handleUploadedCloudBookFile(params: {
  sourceProvider: BookSourceProvider;
  entry: CloudFileEntry;
  file: File;
  existingCachedMeta?: BookMetadata;
  progressIndex?: readonly ProgressIndexEntry[];
  zipCodepage?: ZipCodepage;
  syncEngine?: CloudSyncEngine | null;
  validateSource?: () => boolean;
}): Promise<{ updatedHistoryOrCache: boolean; cachedThumbnail: boolean }> {
  const {
    sourceProvider,
    entry,
    file,
    existingCachedMeta,
    progressIndex = [],
    zipCodepage = 'auto',
    syncEngine,
  } = params;
  const cleanRemotePath = stripLocalCloudCachePrefix(entry.relativePath);
  const sourcePathKey = buildCloudSourcePathKey(sourceProvider, cleanRemotePath);
  const sourceUri = resolveSourceUri(sourceProvider, cleanRemotePath);
  const validateSource = () =>
    params.validateSource?.() !== false &&
    resolveSourceUri(sourceProvider, cleanRemotePath) === sourceUri;
  const skipped = { updatedHistoryOrCache: false, cachedThumbnail: false };
  if (!validateSource()) return skipped;

  const matchedProgress =
    matchRemoteEntryProgress(
      progressIndex.filter((item) => matchesCloudCachedAccount(sourceProvider, item.sourceUri)),
      {
        relativePath: cleanRemotePath,
        name: entry.name,
        size: entry.size || file.size,
        providerHash: entry.providerHash,
        providerHashKey: sourceProvider.sourceId,
      }
    ) ?? null;

  const location = await getCloudBookCacheLocation(sourceProvider, cleanRemotePath);
  if (!validateSource()) return skipped;
  const cached = location.existingMeta ?? existingCachedMeta;
  if (cached && matchesCachedBook(sourceProvider, cached)) {
    const res = await refreshCachedCloudBookFromFile({
      sourceProvider,
      entry,
      file,
      existingMeta: cached,
      zipCodepage,
      syncEngine,
      fallbackProgressEntry: matchedProgress?.entry,
      validateSource,
    });
    return { updatedHistoryOrCache: Boolean(res), cachedThumbnail: Boolean(res) };
  }

  if (matchedProgress) {
    const { localRelPath, expectedPathHash: expectedHash } = location;
    const nowMs = Date.now();
    const syntheticExisting: BookMetadata = {
      pathHash: expectedHash,
      opfsKey: `raw_${expectedHash}_${entry.name}`,
      relativePath: localRelPath,
      fileName: entry.name,
      format: inferBookFormatFromFileName(entry.name) ?? 'fb2',
      title: matchedProgress.entry.title || entry.name,
      authors: matchedProgress.entry.author ? [matchedProgress.entry.author] : [],
      genres: [],
      toc: [],
      chapterCount: Math.max(1, (matchedProgress.entry.anchor?.chapterIndex ?? 0) + 1),
      totalChars: Math.max(1000, matchedProgress.entry.fileSize ?? file.size),
      fileSize: matchedProgress.entry.fileSize ?? file.size,
      parserVersion: 1,
      isPinned: false,
      lastOpenedAt: matchedProgress.entry.t || nowMs,
      addedAt: nowMs,
      sourceId: sourceProvider.sourceId,
      sourceUri,
      syncBookId: matchedProgress.entry.bookId,
      contentHash: matchedProgress.entry.contentHash,
    };

    const res = await refreshCachedCloudBookFromFile({
      sourceProvider,
      entry,
      file,
      existingMeta: syntheticExisting,
      zipCodepage,
      createIfMissing: true,
      syncEngine,
      fallbackProgressEntry: matchedProgress.entry,
      validateSource,
    });
    return { updatedHistoryOrCache: Boolean(res), cachedThumbnail: Boolean(res) };
  }

  const coverBlob = await parseUploadedCover(file, zipCodepage);

  const contentHash = await computeSampledContentHash(file);
  if (!validateSource()) return skipped;
  const bookId = `bk_${contentHash.slice(0, 24)}`;
  if (!coverBlob) {
    await deleteCoverThumbnailForBook({ bookId, sourcePathKey }).catch(() => {});
    return { updatedHistoryOrCache: false, cachedThumbnail: false };
  }
  await deleteCoverThumbnailsBySourcePathKey(sourcePathKey, bookId).catch(() => {});
  const stored = await ensureCoverThumbnailFromBlob(bookId, coverBlob, {
    force: true,
    sourcePathKey,
  }).catch(() => null);
  return { updatedHistoryOrCache: false, cachedThumbnail: Boolean(stored) };
}

async function parseUploadedCover(file: File, zipCodepage: ZipCodepage) {
  // Validate with the same worker as an open. A book without artwork is valid;
  // a corrupt book must not silently erase the last usable thumbnail.
  const store = getPlatform().fileStore;
  const scratchKey = `upload_${crypto.randomUUID()}`;
  let parsedHash: string | undefined;
  let coverBlob: Blob | null = null;
  try {
    await store.writeFromStream(scratchKey, blobToReadableStream(file));
    const parsed = await parseDownloadedBook({
      opfsKey: scratchKey,
      relativePath: scratchKey,
      fileName: file.name,
      zipCodepage,
    });
    if (parsed.kind === 'book') {
      parsedHash = parsed.metadata.pathHash;
      if (parsed.metadata.coverAssetId) {
        coverBlob = (await getAsset(parsedHash, parsed.metadata.coverAssetId))?.blob ?? null;
      }
    }
  } finally {
    if (parsedHash) await deleteBookContentData(parsedHash);
    await store.deleteFile(scratchKey);
  }
  return coverBlob;
}

/**
 * Streams a remote book from a `BookSourceProvider` into OPFS via chunked HTTP `Range`
 * + `.part` resumable downloads, parses it in the Worker, computes sampled `contentHash`,
 * matches/restores remote `ReadingAnchor`, bookmarks, and state directly from `progress-index.json.gz`,
 * and optionally pins it offline. If already cached locally, returns immediately without re-downloading.
 */
export async function openOrCacheCloudBook(
  options: OpenCloudBookOptions
): Promise<OpenCloudBookResult> {
  const {
    sourceProvider,
    entry,
    zipCodepage = 'auto',
    pinAfterCache,
    cacheOnly,
    syncEngine,
    onProgress,
    onDownloadProgress,
    signal,
  } = options;
  const platform = getPlatform();
  const cache = new CacheManager(platform.fileStore);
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
  const { expectedPathHash, existingMeta } = location;
  let downloadedEntry: CloudFileEntry | undefined;
  const fetchEdition = async (
    remoteEntry: CloudFileEntry,
    finalOpfsKey: string,
    protectedPathHashes: readonly string[]
  ) => {
    const download = await downloadCloudFileResumable({
      protectedPathHashes,
      validateSource,
      sourceProvider,
      entry: { ...remoteEntry, relativePath: cleanRemotePath },
      finalOpfsKey,
      fileStore: platform.fileStore,
      signal,
      onProgress: (info) => {
        onDownloadProgress?.(info);
        onProgress?.({ stage: 'reading', percent: Math.min(20, Math.round(info.percent * 0.2)) });
      },
    });
    downloadedEntry = {
      ...remoteEntry,
      size: download.totalBytes,
      eTag: download.eTag ?? download.rev ?? remoteEntry.eTag,
      mtime: download.lastModified ?? remoteEntry.mtime,
    };
  };
  if (existingMeta) {
    let latestMeta = await getBookMetadata(expectedPathHash);
    if (!latestMeta || !validateSource() || !matchesCachedBook(sourceProvider, latestMeta))
      throw new DOMException('Cached book changed', 'AbortError');
    if (pinAfterCache)
      latestMeta = await pinCloudEdition(
        cache,
        latestMeta,
        () => validateSource() && !signal?.aborted
      );

    let effectiveEntry = entry;
    let shouldRefreshUpdated = hasRemoteBookVersionChanged(latestMeta, effectiveEntry);
    const canRefresh =
      (shouldRefreshUpdated || options.checkRemoteUpdate) &&
      (typeof navigator === 'undefined' || navigator.onLine !== false) &&
      (await sourceProvider.isAuthenticated().catch(() => false));
    if (canRefresh && !shouldRefreshUpdated) {
      try {
        const liveMeta = await Promise.race([
          sourceProvider.getFileMeta(cleanRemotePath),
          new Promise<null>((resolve) => window.setTimeout(() => resolve(null), 2500)),
        ]);
        if (liveMeta && !liveMeta.isFolder) {
          effectiveEntry = liveMeta;
          shouldRefreshUpdated = hasRemoteBookVersionChanged(latestMeta, liveMeta);
        }
      } catch {
        // Offline/network errors fall back seamlessly to the cached copy.
      }
    }

    if (!canRefresh || !shouldRefreshUpdated) {
      const cached = await readCachedEdition(expectedPathHash);
      if (!cached || !validateSource() || !matchesCachedBook(sourceProvider, cached.metadata))
        throw new DOMException('Cached book changed', 'AbortError');
      return { kind: 'book', ...cached, fromCache: true };
    }

    onProgress?.({ stage: 'reading', percent: 2 });
    if (!cacheOnly && latestMeta.format === 'txt') await syncEngine?.getCachedOrLoadProgressIndex();
    const staged = await stageBookReplacement({
      book: latestMeta,
      fileStore: platform.fileStore,
      fileName: effectiveEntry.name,
      interactiveText: latestMeta.format === 'txt',
      zipCodepage,
      signal,
      onProgress,
      validateSource,
      archiveInnerPath: options.archiveInnerPath,
      write: (finalOpfsKey, protectedPaths) =>
        fetchEdition(effectiveEntry, finalOpfsKey, protectedPaths),
    }).catch(async (error) => {
      if (
        downloadedEntry ||
        signal?.aborted ||
        (error instanceof DOMException && error.name === 'AbortError')
      )
        throw error;
      const metadata = await getBookMetadata(expectedPathHash);
      if (!metadata?.opfsKey || !(await platform.fileStore.exists(metadata.opfsKey))) throw error;
      const cached = await readCachedEdition(expectedPathHash, metadata);
      if (!cached || !validateSource()) throw error;
      return { fallback: cached };
    });
    if ('fallback' in staged)
      return {
        kind: 'book',
        ...staged.fallback,
        fromCache: true,
      };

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

  onProgress?.({ stage: 'reading', percent: 2 });
  if (!cacheOnly && /\.(txt|zip)$/i.test(entry.name))
    await syncEngine?.getCachedOrLoadProgressIndex();
  if (pinAfterCache) await cache.ensurePersistentStorage();
  const priorMembers =
    !options.archiveInnerPath && /\.zip$/i.test(entry.name)
      ? await listCachedArchiveMembers(sourceProvider, cleanRemotePath)
      : [];
  const stageOptions = {
    fileStore: platform.fileStore,
    zipCodepage,
    interactiveText: true,
    validateSource,
    fileName: entry.name,
  };
  const staged = await stageCloudBook({
    ...stageOptions,
    book: newCloudBook(location, entry, cacheOnly, pinAfterCache),
    write: (finalOpfsKey, protectedPaths) => fetchEdition(entry, finalOpfsKey, protectedPaths),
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
      downloadedEntry ?? entry,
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
