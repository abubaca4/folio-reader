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
  putBookMetadata,
  putBookState,
  syncUpdatedBookCoverThumbnail,
} from '@/storage';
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
import {
  recalculateBookStateAfterReplace,
  readReplacementChapters,
  upsertLocalProgressIndexForBook,
} from './localHistory';
import {
  blobToReadableStream,
  downloadCloudFileResumable,
  getCloudFileCacheSourceId,
  type DownloadProgressInfo,
} from './resumableDownload';
import type { CloudSyncEngine } from './syncEngine';
import { stageBookReplacement } from './bookReplacement';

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
    const updated = await staged.commit((parsed, current) =>
      withRemoteVersionFields(parsed, sourceProvider, entry, {
        sourceUri: resolveSourceUri(sourceProvider, entry.relativePath),
        contentHash: staged.contentHash,
        syncBookId: current.syncBookId ?? matched?.bookId,
      })
    );
    // Keep existing reading state associated with the new edition after replacement.
    if (existing) {
      const state = await getBookState(updated.pathHash);
      const next = recalculateBookStateAfterReplace(
        existing,
        updated,
        state,
        now,
        await readReplacementChapters(updated, state)
      );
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

/**
 * Compares a locally cached book's stored remote version fingerprint against a fresh
 * cloud entry (`etag`/`rev`, `size`, and `lastModified`/`mtime`).
 */
export function hasRemoteBookVersionChanged(
  local: Pick<
    BookMetadata,
    'remoteEtag' | 'remoteRev' | 'remoteSize' | 'remoteMtime' | 'remoteLastModified'
  >,
  remote: Pick<CloudFileEntry, 'eTag' | 'size' | 'mtime'>
): boolean {
  const localTag = local.remoteEtag ?? local.remoteRev;
  if (localTag && remote.eTag) {
    if (localTag !== remote.eTag) return true;
    return remote.size > 0 && local.remoteSize !== undefined && local.remoteSize !== remote.size;
  }
  const localTime = local.remoteMtime ?? local.remoteLastModified;
  if (remote.size > 0 && local.remoteSize !== undefined && local.remoteSize !== remote.size) {
    return true;
  }
  if (remote.mtime > 0 && localTime !== undefined && localTime !== remote.mtime) {
    return true;
  }
  if (localTag !== undefined && remote.eTag !== undefined && localTag !== remote.eTag) {
    return true;
  }
  return false;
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
  } = params;
  if (!matchesCloudCachedAccount(sourceProvider, existingMeta.sourceUri)) return null;
  const platform = getPlatform();
  const cleanRemotePath = stripLocalCloudCachePrefix(entry.relativePath);
  const sourcePathKey = buildCloudSourcePathKey(sourceProvider, cleanRemotePath);

  const staged = await stageBookReplacement({
    book: existingMeta,
    fileStore: platform.fileStore,
    write: (key) => platform.fileStore.writeFromStream(key, blobToReadableStream(file)),
    fileName: entry.name,
    zipCodepage,
    createIfMissing,
  });
  let updatedMeta: BookMetadata;
  try {
    updatedMeta = await staged.commit((parsed, current) =>
      withRemoteVersionFields(parsed, sourceProvider, entry, {
        sourceUri: resolveSourceUri(sourceProvider, cleanRemotePath),
        contentHash: staged.contentHash,
        syncBookId: current.syncBookId ?? fallbackProgressEntry?.bookId,
      })
    );
  } finally {
    await staged.discard();
  }

  const existingLocalState = await getBookState(existingMeta.pathHash);
  const prevState: BookStateRecord | undefined =
    existingLocalState ??
    (fallbackProgressEntry
      ? {
          pathHash: updatedMeta.pathHash,
          updatedAt: fallbackProgressEntry.stateUpdatedAt ?? fallbackProgressEntry.t,
          percent: fallbackProgressEntry.p,
          anchor: fallbackProgressEntry.anchor,
          bookmarks: fallbackProgressEntry.bookmarks,
          bookmarkTombstones: fallbackProgressEntry.bookmarkTombstones,
          syncBookId: fallbackProgressEntry.bookId,
          perBookOverrides: fallbackProgressEntry.perBookOverrides,
        }
      : undefined);

  const updatedState = recalculateBookStateAfterReplace(
    existingMeta,
    updatedMeta,
    prevState,
    Date.now(),
    await readReplacementChapters(updatedMeta, prevState)
  );
  if (updatedState) {
    await putBookState(updatedState);
  }
  await upsertLocalProgressIndexForBook(updatedMeta, updatedState).catch(() => {});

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
  return { metadata: updatedMeta, state: updatedState };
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
  const cached = location.existingMeta ?? existingCachedMeta;
  if (cached && matchesCloudCachedAccount(sourceProvider, cached.sourceUri)) {
    const res = await refreshCachedCloudBookFromFile({
      sourceProvider,
      entry,
      file,
      existingMeta: cached,
      zipCodepage,
      syncEngine,
      fallbackProgressEntry: matchedProgress?.entry,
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
      sourceUri: resolveSourceUri(sourceProvider, cleanRemotePath),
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
    });
    return { updatedHistoryOrCache: Boolean(res), cachedThumbnail: Boolean(res) };
  }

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
  const contentHash = await computeSampledContentHash(file);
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
  const requestedMember = options.preferredMember?.archiveInnerPath
    ? await getBookMetadata(options.preferredMember.pathHash)
    : undefined;
  const location =
    requestedMember?.archiveInnerPath &&
    stripLocalCloudCachePrefix(requestedMember.relativePath).startsWith(`${cleanRemotePath}::`) &&
    matchesCloudCachedAccount(sourceProvider, requestedMember.sourceUri)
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
  const linkSource = async (member: BookMetadata) => {
    const sourceUri = resolveSourceUri(sourceProvider, cleanRemotePath);
    const linked = withRemoteVersionFields(member, sourceProvider, entry, { sourceUri });
    await putBookMetadata(linked);
    return linked;
  };
  if (existingMeta) {
    if (pinAfterCache && !existingMeta.isPinned) {
      await cache.setPinned(existingMeta.pathHash, true);
    }
    const latestMeta = (await getBookMetadata(expectedPathHash)) ?? existingMeta;
    const existingState = await getBookState(expectedPathHash);

    let effectiveEntry = entry;
    let shouldRefreshUpdated = hasRemoteBookVersionChanged(latestMeta, effectiveEntry);
    if (!shouldRefreshUpdated && options.checkRemoteUpdate) {
      const online = typeof navigator === 'undefined' || navigator.onLine !== false;
      if (online && (await sourceProvider.isAuthenticated().catch(() => false))) {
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
    }

    if (!shouldRefreshUpdated) {
      return { kind: 'book', metadata: latestMeta, state: existingState, fromCache: true };
    }

    onProgress?.({ stage: 'reading', percent: 2 });
    if (latestMeta.format === 'txt') await syncEngine?.getCachedOrLoadProgressIndex();
    let downloaded = false;
    const staged = await stageBookReplacement({
      book: latestMeta,
      fileStore: platform.fileStore,
      fileName: effectiveEntry.name,
      interactiveText: latestMeta.format === 'txt',
      zipCodepage,
      signal,
      onProgress,
      write: async (finalOpfsKey) => {
        await downloadCloudFileResumable({
          protectedPathHash: latestMeta.pathHash,
          sourceProvider,
          entry: { ...effectiveEntry, relativePath: cleanRemotePath },
          finalOpfsKey,
          fileStore: platform.fileStore,
          signal,
          onProgress: (info) => {
            onDownloadProgress?.(info);
            onProgress?.({
              stage: 'reading',
              percent: Math.min(20, Math.round(info.percent * 0.2)),
            });
          },
        });
        downloaded = true;
      },
    }).catch(async (error) => {
      if (
        downloaded ||
        signal?.aborted ||
        (error instanceof DOMException && error.name === 'AbortError')
      )
        throw error;
      if (
        !(await getBookMetadata(expectedPathHash)) ||
        !latestMeta.opfsKey ||
        !(await platform.fileStore.exists(latestMeta.opfsKey))
      )
        throw error;
      return undefined;
    });
    if (!staged)
      return { kind: 'book', metadata: latestMeta, state: existingState, fromCache: true };

    let updatedMeta: BookMetadata;
    try {
      updatedMeta = await staged.commit((parsed, current) =>
        withRemoteVersionFields(parsed, sourceProvider, effectiveEntry, {
          sourceUri: resolveSourceUri(sourceProvider, cleanRemotePath),
          contentHash: staged.contentHash,
          syncBookId: current.syncBookId,
        })
      );
    } finally {
      await staged.discard();
    }

    const currentState = await getBookState(updatedMeta.pathHash);
    const updatedState = recalculateBookStateAfterReplace(
      latestMeta,
      updatedMeta,
      currentState,
      Date.now(),
      await readReplacementChapters(updatedMeta, currentState)
    );
    if (updatedState) await putBookState(updatedState);
    await upsertLocalProgressIndexForBook(updatedMeta, updatedState).catch(() => {});
    await syncUpdatedBookCoverThumbnail({
      meta: updatedMeta,
      prevMeta: latestMeta,
      sourcePathKey: buildCloudSourcePathKey(sourceProvider, cleanRemotePath),
    }).catch(() => {});
    if (syncEngine) await syncEngine.markBookStateDirty(updatedMeta.pathHash).catch(() => {});
    return {
      kind: 'book',
      metadata: updatedMeta,
      state: updatedState,
      fromCache: false,
      updatedFromCloud: true,
    };
  }

  onProgress?.({ stage: 'reading', percent: 2 });
  // A previous ZIP member can own the raw archive even when the outer path
  // has no metadata. Cancelling a TXT preview must leave those bytes alone.
  const baseKey = `raw_${expectedPathHash}_${entry.name}`;
  const finalOpfsKey =
    /\.zip$/i.test(entry.name) && (await platform.fileStore.exists(baseKey))
      ? `raw_${expectedPathHash}_${Date.now()}_${entry.name}`
      : baseKey;
  const downloadRes = await downloadCloudFileResumable({
    sourceProvider,
    entry: { ...entry, relativePath: cleanRemotePath },
    finalOpfsKey,
    fileStore: platform.fileStore,
    signal,
    onProgress: (info) => {
      onDownloadProgress?.(info);
      const scaled = Math.min(20, Math.round(info.percent * 0.2));
      onProgress?.({ stage: 'reading', percent: scaled });
    },
  });

  if (/\.(txt|zip)$/i.test(entry.name)) await syncEngine?.getCachedOrLoadProgressIndex();
  const ingestRes = await parseDownloadedBook({
    opfsKey: downloadRes.opfsKey,
    interactive: true,
    cachedWithoutReading: cacheOnly,
    signal,
    relativePath: localRelPath,
    fileName: entry.name,
    archiveInnerPath: options.archiveInnerPath,
    zipCodepage,
    onProgress,
  });

  if (ingestRes.kind === 'archive-directory') {
    return { ...ingestRes, linkSource };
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

  const progressIdx = syncEngine
    ? await syncEngine.getCachedOrLoadProgressIndex()
    : await getPersistedProgressIndex();
  if (progressIdx.length > 0) {
    const match = findCloudBookProgressMatch(
      progressIdx,
      sourceProvider,
      entry,
      meta,
      contentHash,
      sourceUri
    );
    if (match) {
      matchedBookId = match.entry.bookId;
      matchedIndexEntry = match.entry;
    }
  }

  meta = withRemoteVersionFields(meta, sourceProvider, entry, {
    sourceUri,
    contentHash: contentHash || meta.contentHash,
    syncBookId: matchedBookId ?? meta.syncBookId,
  });
  if (pinAfterCache) {
    meta.isPinned = true;
    await cache.ensurePersistentStorage();
  }
  await putBookMetadata(meta);

  if (syncEngine && matchedBookId && !cacheOnly) {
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
      } else {
        restoredState = await getBookState(meta.pathHash);
      }
    } catch {
      restoredState = await getBookState(meta.pathHash);
    }
  } else {
    restoredState = await getBookState(meta.pathHash);
  }

  if (
    matchedIndexEntry &&
    (!restoredState ||
      (matchedIndexEntry.stateUpdatedAt ?? matchedIndexEntry.t) > restoredState.updatedAt)
  ) {
    const { anchor, bookmarks, bookmarkTombstones, perBookOverrides } = matchedIndexEntry;
    restoredState = {
      pathHash: meta.pathHash,
      updatedAt: matchedIndexEntry.stateUpdatedAt ?? matchedIndexEntry.t,
      percent: matchedIndexEntry.p,
      syncBookId: matchedBookId,
      anchor: anchor && { ...anchor, chapterIndex: resolveChapterIndexForAnchor(meta, anchor) },
      bookmarks,
      bookmarkTombstones,
      perBookOverrides,
    };
    await putBookState(restoredState);
  }
  if (!cacheOnly) await upsertLocalProgressIndexForBook(meta, restoredState).catch(() => {});
  if (!cacheOnly && meta.textEncodingUpdatedAt)
    await syncEngine?.markProgressIndexDirty().catch(() => {});

  return {
    kind: 'book',
    metadata: meta,
    state: restoredState,
    fromCache: false,
  };
}
