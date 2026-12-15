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
  /** When true (e.g. opening cached book from LibraryView while online), probe `getFileMeta`. */
  checkRemoteUpdate?: boolean;
  syncEngine?: CloudSyncEngine | null;
  onProgress?: (progress: ParseProgress) => void;
  onDownloadProgress?: (info: DownloadProgressInfo) => void;
  signal?: AbortSignal;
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

export function matchesCloudCachedAccount(provider: BookSourceProvider, sourceUri?: string): boolean {
  if (!provider.getAccountLabel) {
    const saved = sourceUri ? parseSourceUri(sourceUri) : null;
    return !sourceUri || (saved?.providerType === provider.providerType && !saved.accountLabel);
  }
  return matchesCloudAccount(provider, sourceUri);
}

export function mayMatchCloudBookByPath(
  provider: BookSourceProvider,
  book: { sourceId?: string; sourceUri?: string },
): boolean {
  const savedType = (book.sourceUri && parseSourceUri(book.sourceUri)?.providerType)
    || book.sourceId?.split(':')[0];
  return (savedType !== provider.providerType && book.sourceId !== provider.sourceId)
    || matchesCloudCachedAccount(provider, book.sourceUri);
}

async function getCloudBookCacheLocation(provider: BookSourceProvider, remotePath: string) {
  const cacheSourceId = getCloudFileCacheSourceId(provider);
  const localRelPath = buildCloudRelativePath(cacheSourceId, remotePath);
  const expectedPathHash = await computePathHash(localRelPath);
  const existing = await getBookMetadata(expectedPathHash);
  if (existing || cacheSourceId === provider.sourceId) {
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
  if (!cleanOuter.includes('::')) {
    const candidates = (await listBooks().catch(() => [] as BookMetadata[])).filter((m) =>
      m.archiveInnerPath
      && stripLocalCloudCachePrefix(m.relativePath).startsWith(`${cleanOuter}::`)
      && (m.sourceId?.split(':')[0] === provider.providerType
        || parseSourceUri(m.sourceUri ?? '')?.providerType === provider.providerType)
      && matchesCloudCachedAccount(provider, m.sourceUri));
    if (candidates.length === 1) {
      const candidate = candidates[0]!;
      return { localRelPath: candidate.relativePath, expectedPathHash: candidate.pathHash, existingMeta: candidate };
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
  local: Pick<BookMetadata, 'remoteEtag' | 'remoteRev' | 'remoteSize' | 'remoteMtime' | 'remoteLastModified'>,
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

export function buildCloudSourcePathKey(source: string | BookSourceProvider, remotePath: string): string {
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
  syncEngine?: CloudSyncEngine | null;
  fallbackProgressEntry?: ProgressIndexEntry;
}): Promise<{ metadata: BookMetadata; state?: BookStateRecord } | null> {
  const {
    sourceProvider,
    entry,
    file,
    existingMeta,
    zipCodepage = 'auto',
    syncEngine,
    fallbackProgressEntry,
  } = params;
  if (!matchesCloudCachedAccount(sourceProvider, existingMeta.sourceUri)) return null;
  const platform = getPlatform();
  const cleanRemotePath = stripLocalCloudCachePrefix(entry.relativePath);
  const localRelPath = existingMeta.relativePath.split('::')[0]!;
  const targetOpfsKey = existingMeta.opfsKey || `raw_${existingMeta.pathHash}_${entry.name}`;
  const sourcePathKey = buildCloudSourcePathKey(sourceProvider, cleanRemotePath);

  await platform.fileStore.writeFromStream(targetOpfsKey, blobToReadableStream(file));

  const ingestRes = await parseDownloadedBook({
    opfsKey: targetOpfsKey,
    relativePath: localRelPath,
    fileName: entry.name,
    zipCodepage,
  });
  if (ingestRes.kind !== 'book') {
    await deleteBookContentData(existingMeta.pathHash);
    throw new BookParseError(entry.name, 'Expected one book, got a multi-book archive');
  }

  const parsedHash = ingestRes.metadata.format === 'txt' ? ingestRes.metadata.contentHash : undefined;
  const blob = parsedHash ? undefined : await platform.fileStore.getFile(targetOpfsKey);
  const newContentHash = parsedHash ?? (blob ? await computeSampledContentHash(blob) : existingMeta.contentHash);
  const freshMeta = (await getBookMetadata(existingMeta.pathHash)) ?? existingMeta;
  const resolvedSyncBookId = freshMeta.syncBookId ?? fallbackProgressEntry?.bookId;
  const updatedMeta = withRemoteVersionFields(ingestRes.metadata, sourceProvider, entry, {
    sourceUri: resolveSourceUri(sourceProvider, cleanRemotePath),
    contentHash: newContentHash,
    syncBookId: resolvedSyncBookId,
    isPinned: freshMeta.isPinned,
  });
  await putBookMetadata(updatedMeta);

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
    matchRemoteEntryProgress(progressIndex.filter(item => matchesCloudCachedAccount(sourceProvider, item.sourceUri)), {
      relativePath: cleanRemotePath,
      name: entry.name,
      size: entry.size || file.size,
      providerHash: entry.providerHash,
      providerHashKey: sourceProvider.sourceId,
    }) ?? null;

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
    const parsed = await parseDownloadedBook({ opfsKey: scratchKey, relativePath: scratchKey, fileName: file.name, zipCodepage });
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
    syncEngine,
    onProgress,
    onDownloadProgress,
    signal,
  } = options;
  const platform = getPlatform();
  const cache = new CacheManager(platform.fileStore);
  const cleanRemotePath = stripLocalCloudCachePrefix(entry.relativePath);
  const { localRelPath, expectedPathHash, existingMeta } = await getCloudBookCacheLocation(sourceProvider, cleanRemotePath);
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

    // Remote file changed: download & re-parse while preserving reading anchor & recalculating %/fileSize
    onProgress?.({ stage: 'reading', percent: 2 });
    // TXT reparse may ask for the encoding; PDF reparse may ask for a
    // password when the stored one is missing or no longer valid. Cancelling
    // either aborts before the cached book is replaced.
    const interactive = latestMeta.format === 'txt' || latestMeta.format === 'pdf';
    const finalOpfsKey = interactive
      ? `raw_${expectedPathHash}_${Date.now()}_${effectiveEntry.name}`
      : latestMeta.opfsKey || `raw_${expectedPathHash}_${effectiveEntry.name}`;
    let dl;
    try {
      dl = await downloadCloudFileResumable({
        sourceProvider,
        entry: { ...effectiveEntry, relativePath: cleanRemotePath },
        finalOpfsKey,
        fileStore: platform.fileStore,
        signal,
        onProgress: (info) => {
          onDownloadProgress?.(info);
          const scaled = Math.min(20, Math.round(info.percent * 0.2));
          onProgress?.({ stage: 'reading', percent: scaled });
        },
      });
    } catch (err) {
      if (signal?.aborted || (err instanceof DOMException && err.name === 'AbortError')) throw err;
      // Download writes a separate .part first. Only a still-cached book is a fallback.
      if (!(await getBookMetadata(expectedPathHash)) || !(await platform.fileStore.exists(latestMeta.opfsKey || finalOpfsKey))) throw err;
      return { kind: 'book', metadata: latestMeta, state: existingState, fromCache: true };
    }
    if (interactive) await syncEngine?.getCachedOrLoadProgressIndex();
    const reparsed = await parseDownloadedBook({
        opfsKey: dl.opfsKey,
        interactive,
        signal,
        relativePath: localRelPath,
        fileName: effectiveEntry.name,
        zipCodepage,
        onProgress,
      });
      if (reparsed.kind === 'book') {
        const parsedHash = reparsed.metadata.format === 'txt' ? reparsed.metadata.contentHash : undefined;
        const blob = parsedHash ? undefined : await platform.fileStore.getFile(dl.opfsKey);
        const newContentHash = parsedHash ?? (blob ? await computeSampledContentHash(blob) : latestMeta.contentHash);
        const freshMeta = (await getBookMetadata(latestMeta.pathHash)) ?? latestMeta;
        const updatedMeta = withRemoteVersionFields(reparsed.metadata, sourceProvider, effectiveEntry, {
          sourceUri: resolveSourceUri(sourceProvider, cleanRemotePath),
          contentHash: newContentHash,
          syncBookId: freshMeta.syncBookId,
          isPinned: freshMeta.isPinned,
        });
        await putBookMetadata(updatedMeta);

        const parsedChapters = await readReplacementChapters(updatedMeta, existingState);
        const updatedState = recalculateBookStateAfterReplace(
          latestMeta,
          updatedMeta,
          existingState,
          Date.now(),
          parsedChapters
        );
        if (updatedState) {
          await putBookState(updatedState);
        }
        await upsertLocalProgressIndexForBook(updatedMeta, updatedState).catch(() => {});
        await syncUpdatedBookCoverThumbnail({
          meta: updatedMeta,
          prevMeta: latestMeta,
          sourcePathKey: buildCloudSourcePathKey(sourceProvider, cleanRemotePath),
        }).catch(() => {});
        if (syncEngine) {
          await syncEngine.markBookStateDirty(updatedMeta.pathHash).catch(() => {});
        }
        return {
          kind: 'book',
          metadata: updatedMeta,
          state: updatedState,
          fromCache: false,
          updatedFromCloud: true,
        };
      }
    await deleteBookContentData(latestMeta.pathHash);
    return { ...reparsed, linkSource };
  }

  onProgress?.({ stage: 'reading', percent: 2 });
  // A previous ZIP member can own the raw archive even when the outer path
  // has no metadata. Cancelling a TXT preview must leave those bytes alone.
  const baseKey = `raw_${expectedPathHash}_${entry.name}`;
  const finalOpfsKey = /\.zip$/i.test(entry.name) && await platform.fileStore.exists(baseKey)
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
    signal,
    relativePath: localRelPath,
    fileName: entry.name,
    zipCodepage,
    onProgress,
  });

  if (ingestRes.kind === 'archive-directory') {
    return { ...ingestRes, linkSource };
  }

  let meta = ingestRes.metadata;
  const archiveInnerPath = meta.format === 'txt' ? meta.archiveInnerPath : undefined;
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
    const candidates = progressIdx.filter(item =>
      (contentHash && item.contentHash.trim().toLowerCase() === contentHash) || mayMatchCloudBookByPath(sourceProvider, item),
    );
    const match = matchBookIdentity(candidates, {
      contentHash: contentHash || undefined,
      providerHash: entry.providerHash,
      providerHashKey: sourceProvider.sourceId,
      pathOrUri: sourceUri,
      fileName: archiveInnerPath ? meta.fileName : entry.name,
      archiveInnerPath,
      title: meta.title,
      author: meta.authors[0],
    });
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
      } else {
        restoredState = await getBookState(meta.pathHash);
      }
    } catch {
      restoredState = await getBookState(meta.pathHash);
    }
  } else {
    restoredState = await getBookState(meta.pathHash);
  }

  if (matchedIndexEntry && (!restoredState || (matchedIndexEntry.stateUpdatedAt ?? matchedIndexEntry.t) > restoredState.updatedAt)) {
    const { anchor, bookmarks, bookmarkTombstones, perBookOverrides } = matchedIndexEntry;
    restoredState = {
      pathHash: meta.pathHash, updatedAt: matchedIndexEntry.stateUpdatedAt ?? matchedIndexEntry.t,
      percent: matchedIndexEntry.p, syncBookId: matchedBookId,
      anchor: anchor && { ...anchor, chapterIndex: resolveChapterIndexForAnchor(meta, anchor) },
      bookmarks, bookmarkTombstones, perBookOverrides,
    };
    await putBookState(restoredState);
  }
  await upsertLocalProgressIndexForBook(meta, restoredState).catch(() => {});
  if (meta.textEncodingUpdatedAt) await syncEngine?.markProgressIndexDirty().catch(() => {});

  return {
    kind: 'book',
    metadata: meta,
    state: restoredState,
    fromCache: false,
  };
}
