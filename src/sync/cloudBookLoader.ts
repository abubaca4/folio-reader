import type { ParseProgress } from '@/parsers';
import { inferBookFormatFromFileName } from '@/parsers/registry';
import { BookParseError } from '@/parsers/bookParseError';
import { importBookFromOpfsFile } from '@/parsers/parserClient';
import { getPlatform } from '@/platform';
import { resolveChapterIndexForAnchor } from '@/reader/anchor';
import {
  CacheManager,
  deleteCoverThumbnailForBook,
  deleteCoverThumbnailsBySourcePathKey,
  ensureCoverThumbnailFromBlob,
  getAsset,
  deleteBookContentData,
  getBookMetadata,
  getBookState,
  getPersistedProgressIndex,
  listBooks,
  putBookState,
  syncUpdatedBookCoverThumbnail,
} from '@/storage';
import { isSameCachedEdition } from '@/storage/replacement/commit';
import {
  type BookSourceProvider,
  type CloudFileEntry,
  formatSourceUri,
  matchesCloudAccount,
  cloudThumbnailSourceId,
  parseSourceUri,
  stripLocalCloudCachePrefix,
} from '@/storage/providers';
import type { BookMetadata, BookStateRecord, ZipCodepage } from '@/types/book';
import { computePathHash } from '@/utils/pathHash';
import {
  computeSampledContentHash,
  matchBookIdentity,
  matchRemoteEntryProgress,
  type ProgressIndexEntry,
} from './bookIdentity';
import { prepareReplacementState, upsertLocalProgressIndexForBook } from './localHistory';
import {
  blobToReadableStream,
  downloadCloudFileResumable,
  getCloudFileCacheSourceId,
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
  const { existingMeta } = await getCloudBookCacheLocation(sourceProvider, entry.relativePath);
  return Boolean(
    existingMeta?.opfsKey &&
    !hasRemoteBookVersionChanged(existingMeta, entry) &&
    (await getPlatform().fileStore.exists(existingMeta.opfsKey))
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
  byteLimit: number
): Promise<'downloaded' | 'cached'> {
  const platform = getPlatform();
  const location = await getCloudBookCacheLocation(sourceProvider, entry.relativePath);
  const existing = location.existingMeta;
  if (
    existing?.opfsKey &&
    (await platform.fileStore.exists(existing.opfsKey)) &&
    !hasRemoteBookVersionChanged(existing, entry)
  )
    return 'cached';
  if (entry.size > byteLimit || byteLimit <= 0)
    throw new DOMException('Cache is full', 'QuotaExceededError');
  const now = Date.now();
  const target = existing ?? {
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
    isPinned: false,
    lastOpenedAt: 0,
    addedAt: now,
    cachedWithoutReading: true,
  };
  const staged = await stageBookReplacement({
    book: target,
    fileStore: platform.fileStore,
    fileName: entry.name,
    zipCodepage,
    signal,
    batch: true,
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
          resolveSourceUri(sourceProvider, entry.relativePath)
        )?.entry
      : undefined;
    const { metadata: updated } = await staged.commit((parsed, current) =>
      withRemoteVersionFields(parsed, sourceProvider, entry, {
        sourceUri: resolveSourceUri(sourceProvider, entry.relativePath),
        contentHash: staged.contentHash,
        syncBookId: current.syncBookId ?? matched?.bookId,
      })
    );
    // Keep existing reading state associated with the new edition after replacement.
    if (existing) {
      const state = await getBookState(updated.pathHash);
      const next = await prepareReplacementState(existing, updated, state, now);
      if (next) await putBookState(next);
    } else if (matched) {
      const { anchor, bookmarks, bookmarkTombstones, perBookOverrides } = matched;
      await putBookState({
        pathHash: updated.pathHash,
        updatedAt: matched.stateUpdatedAt ?? matched.t,
        percent: matched.p,
        syncBookId: matched.bookId,
        bookmarks,
        bookmarkTombstones,
        perBookOverrides,
        anchor: anchor && {
          ...anchor,
          chapterIndex: resolveChapterIndexForAnchor(updated, anchor),
        },
      });
    }
    await syncUpdatedBookCoverThumbnail({
      meta: updated,
      prevMeta: existing,
      sourcePathKey: buildCloudSourcePathKey(sourceProvider, entry.relativePath),
    }).catch(() => {});
    return 'downloaded';
  } finally {
    await staged.discard();
  }
}

export type OpenCloudBookResult =
  | {
      kind: 'book';
      metadata: BookMetadata;
      state?: BookStateRecord;
      fromCache: boolean;
      updatedFromCloud?: boolean;
    }
  | {
      kind: 'archive-directory';
      linkSource: (member: BookMetadata) => Promise<BookMetadata>;
      opfsKey: string;
      archivePath: string;
      archiveName: string;
      entries: import('@/parsers').ZipBookEntry[];
    };

function buildCloudRelativePath(sourceId: string, remotePath: string): string {
  const cleanRemote = remotePath.replace(/^\/+/, '');
  return `cloud/${sourceId}/${cleanRemote}`;
}

export function matchesCloudCachedAccount(
  provider: BookSourceProvider,
  sourceUri?: string
): boolean {
  if (!provider.getAccountLabel) {
    const saved = sourceUri ? parseSourceUri(sourceUri) : null;
    return !sourceUri || (saved?.providerType === provider.providerType && !saved.accountLabel);
  }
  return matchesCloudAccount(provider, sourceUri);
}

function matchesCachedBook(provider: BookSourceProvider, book: BookMetadata) {
  return (
    matchesCloudCachedAccount(provider, book.sourceUri) ||
    (Boolean(provider.getAccountLabel) &&
      !provider.getAccountLabel?.() &&
      book.relativePath.startsWith(`cloud/${getCloudFileCacheSourceId(provider)}/`))
  );
}

export function mayMatchCloudBookByPath(
  provider: BookSourceProvider,
  book: { sourceId?: string; sourceUri?: string }
): boolean {
  const savedType =
    (book.sourceUri && parseSourceUri(book.sourceUri)?.providerType) ||
    book.sourceId?.split(':')[0];
  return (
    (savedType !== provider.providerType && book.sourceId !== provider.sourceId) ||
    matchesCloudCachedAccount(provider, book.sourceUri)
  );
}

async function getCloudBookCacheLocation(provider: BookSourceProvider, remotePath: string) {
  const cacheSourceId = getCloudFileCacheSourceId(provider);
  const localRelPath = buildCloudRelativePath(cacheSourceId, remotePath);
  const expectedPathHash = await computePathHash(localRelPath);
  const existing = await getBookMetadata(expectedPathHash);
  if (existing || (cacheSourceId === provider.sourceId && !/\.zip$/i.test(remotePath))) {
    return { localRelPath, expectedPathHash, existingMeta: existing };
  }

  const legacyPath = buildCloudRelativePath(provider.sourceId, remotePath);
  const legacyHash = await computePathHash(legacyPath);
  const legacy = await getBookMetadata(legacyHash);
  if (legacy && matchesCloudCachedAccount(provider, legacy.sourceUri)) {
    return { localRelPath: legacyPath, expectedPathHash: legacyHash, existingMeta: legacy };
  }
  // Archive members are stored under the virtual path `outer.zip::member.fb2`,
  // which neither probe above hashes. When exactly one account-compatible
  // member record exists for this outer archive (e.g. cached before the
  // WebDAV account label gained its host), refresh that record in place
  // instead of creating a duplicate under the new cache namespace.
  const cleanOuter = stripLocalCloudCachePrefix(remotePath);
  if (/\.zip$/i.test(cleanOuter) && !cleanOuter.includes('::')) {
    const candidates = (await listBooks().catch(() => [] as BookMetadata[])).filter(
      (m) =>
        m.archiveInnerPath &&
        stripLocalCloudCachePrefix(m.relativePath).startsWith(`${cleanOuter}::`) &&
        (provider.getAccountLabel || m.sourceId === provider.sourceId) &&
        (m.sourceId?.split(':')[0] === provider.providerType ||
          parseSourceUri(m.sourceUri ?? '')?.providerType === provider.providerType) &&
        matchesCloudCachedAccount(provider, m.sourceUri)
    );
    if (candidates.length === 1) {
      const candidate = candidates[0]!;
      const blob =
        candidate.opfsKey &&
        (await getPlatform()
          .fileStore.getFile(candidate.opfsKey)
          .catch(() => null));
      if (blob) {
        const { inspectZipArchive } = await import('@/parsers/zipArchive');
        const members = await inspectZipArchive(blob, candidate.zipCodepage ?? 'auto').catch(
          () => []
        );
        if (members.length === 1 && members[0]?.decodedPath === candidate.archiveInnerPath) {
          return {
            localRelPath: candidate.relativePath,
            expectedPathHash: candidate.pathHash,
            existingMeta: candidate,
          };
        }
      }
    }
  }
  return { localRelPath, expectedPathHash, existingMeta: undefined };
}

function resolveSourceUri(provider: BookSourceProvider, remotePath: string): string {
  const accountLabel = provider.getAccountLabel?.();
  return formatSourceUri({
    accountLabel,
    providerType: provider.providerType,
    relativePath: remotePath,
  });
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

export function buildCloudSourcePathKey(
  source: string | BookSourceProvider,
  remotePath: string
): string {
  const clean = stripLocalCloudCachePrefix(remotePath).replace(/^\/+/, '').toLowerCase();
  if (typeof source === 'string') return `${source}:${clean}`;
  const accountLabel = source.getAccountLabel?.();
  const sourceId = accountLabel
    ? cloudThumbnailSourceId(source.sourceId, source.providerType, accountLabel)
    : getCloudFileCacheSourceId(source);
  return `${sourceId}:${clean}`;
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
  const requestedMember = options.preferredMember?.archiveInnerPath
    ? await getBookMetadata(options.preferredMember.pathHash)
    : undefined;
  const location =
    requestedMember?.archiveInnerPath &&
    stripLocalCloudCachePrefix(requestedMember.relativePath).startsWith(`${cleanRemotePath}::`) &&
    matchesCachedBook(sourceProvider, requestedMember)
      ? {
          localRelPath: requestedMember.relativePath,
          expectedPathHash: requestedMember.pathHash,
          existingMeta: requestedMember,
        }
      : await getCloudBookCacheLocation(sourceProvider, cleanRemotePath);
  const { localRelPath, expectedPathHash } = location;
  const existingMeta =
    options.archiveInnerPath && location.existingMeta?.archiveInnerPath !== options.archiveInnerPath
      ? undefined
      : location.existingMeta;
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
  const linkSource = (member: BookMetadata) =>
    linkCloudEdition(member, validateSource, (current) =>
      withRemoteVersionFields(current, sourceProvider, downloadedEntry ?? entry, { sourceUri })
    );
  if (existingMeta) {
    if (pinAfterCache && !existingMeta.isPinned) {
      await cache.setPinned(existingMeta.pathHash, true);
    }
    const latestMeta = await getBookMetadata(expectedPathHash);
    if (!latestMeta || !validateSource() || !matchesCachedBook(sourceProvider, latestMeta))
      throw new DOMException('Cached book changed', 'AbortError');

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
    if (latestMeta.format === 'txt') await syncEngine?.getCachedOrLoadProgressIndex();
    const staged = await stageBookReplacement({
      book: latestMeta,
      fileStore: platform.fileStore,
      fileName: effectiveEntry.name,
      interactiveText: latestMeta.format === 'txt',
      zipCodepage,
      signal,
      onProgress,
      validateSource,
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
    await upsertLocalProgressIndexForBook(updatedMeta).catch(() => {});
    await syncUpdatedBookCoverThumbnail({
      meta: updatedMeta,
      prevMeta: latestMeta,
      sourcePathKey,
    }).catch(() => {});
    if (syncEngine) await syncEngine.markBookStateDirty(updatedMeta.pathHash).catch(() => {});
    const current = await readCachedEdition(updatedMeta.pathHash);
    if (!current || !validateSource()) throw new DOMException('Cached book changed', 'AbortError');
    const updatedFromCloud = isSameCachedEdition(updatedMeta, current.metadata);
    return { kind: 'book', ...current, fromCache: !updatedFromCloud, updatedFromCloud };
  }

  onProgress?.({ stage: 'reading', percent: 2 });
  if (/\.(txt|zip)$/i.test(entry.name)) await syncEngine?.getCachedOrLoadProgressIndex();
  if (pinAfterCache) await cache.ensurePersistentStorage();
  const addedAt = Date.now();
  const staged = await stageCloudBook({
    book: {
      pathHash: expectedPathHash,
      relativePath: localRelPath,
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
    },
    write: (finalOpfsKey, protectedPaths) => fetchEdition(entry, finalOpfsKey, protectedPaths),
    fileStore: platform.fileStore,
    signal,
    zipCodepage,
    interactiveText: true,
    archiveInnerPath: options.archiveInnerPath,
    allowArchiveDirectory: true,
    createIfMissing: true,
    validateSource,
    onProgress,
  });
  if (staged.kind === 'archive-directory') return { ...staged, linkSource };
  try {
    const progressIdx = syncEngine
      ? await syncEngine.getCachedOrLoadProgressIndex()
      : await getPersistedProgressIndex();
    const matched = findCloudBookProgressMatch(
      progressIdx,
      sourceProvider,
      entry,
      staged.metadata,
      staged.contentHash ?? '',
      sourceUri
    )?.entry;
    const { metadata: meta } = await staged.commit(
      (parsed) =>
        withRemoteVersionFields(parsed, sourceProvider, downloadedEntry ?? entry, {
          sourceUri,
          syncBookId: matched?.bookId,
        }),
      matched
    );
    if (syncEngine && matched && !cacheOnly) {
      await syncEngine.pullOpenedBookState(meta, 0).catch(() => {});
      await restoreCloudEditionState(meta);
    }
    if (!cacheOnly) await upsertLocalProgressIndexForBook(meta).catch(() => {});
    if (!cacheOnly && meta.textEncodingUpdatedAt)
      await syncEngine?.markProgressIndexDirty().catch(() => {});
    const current = await readCachedEdition(meta.pathHash);
    if (!current || !validateSource()) throw new DOMException('Cached book changed', 'AbortError');
    return { kind: 'book', ...current, fromCache: !isSameCachedEdition(meta, current.metadata) };
  } finally {
    await staged.discard();
  }
}
