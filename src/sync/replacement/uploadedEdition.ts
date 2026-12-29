import { inferBookFormatFromFileName } from '@/parsers/registry';
import { BookParseError } from '@/parsers/import/bookParseError';
import { importBookFromOpfsFile } from '@/parsers/import/client';
import { getPlatform } from '@/platform';
import {
  deleteCoverThumbnailForBook,
  deleteCoverThumbnailsBySourcePathKey,
  ensureCoverThumbnailFromBlob,
  getAsset,
  deleteBookContentData,
  syncUpdatedBookCoverThumbnail,
} from '@/storage';
import {
  type BookSourceProvider,
  type CloudFileEntry,
  stripLocalCloudCachePrefix,
} from '@/storage/providers';
import type { BookMetadata, BookStateRecord, ZipCodepage } from '@/types/book';
import {
  computeSampledContentHash,
  getProgressLastOpenedAt,
  matchRemoteEntryProgress,
  type ProgressIndexEntry,
} from '../bookIdentity';
import { upsertLocalProgressIndexForBook } from '../localHistory';
import { blobToReadableStream } from '../resumableDownload';
import type { CloudSyncEngine } from '../syncEngine';
import { stageBookReplacement } from '../bookReplacement';
import { withRemoteVersionFields } from './cloudEdition';
import {
  buildCloudSourcePathKey,
  getCloudBookCacheLocation,
  matchesCachedBook,
  matchesCloudCachedAccount,
  resolveSourceUri,
} from './cloudLocation';

async function parseDownloadedBook(options: Parameters<typeof importBookFromOpfsFile>[0]) {
  try {
    return await importBookFromOpfsFile(options);
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') throw error;
    throw new BookParseError(options.fileName, error);
  }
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
    const { extractCoverBlobFromFile } = await import('@/parsers/metadata/coverExtractor');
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
  const existing = cached && matchesCachedBook(sourceProvider, cached) ? cached : undefined;
  const previous = matchedProgress?.entry;
  const previousEdition =
    existing ??
    (previous
      ? uploadedHistoryEdition(location, { sourceProvider, entry, file, sourceUri }, previous)
      : undefined);
  if (previousEdition) {
    const res = await refreshCachedCloudBookFromFile({
      sourceProvider,
      entry,
      file,
      existingMeta: previousEdition,
      zipCodepage,
      syncEngine,
      createIfMissing: !existing,
      fallbackProgressEntry: previous,
      validateSource,
    });
    return { updatedHistoryOrCache: Boolean(res), cachedThumbnail: Boolean(res) };
  }

  return cacheUploadedCover(file, zipCodepage, sourcePathKey, validateSource);
}

function uploadedHistoryEdition(
  location: Awaited<ReturnType<typeof getCloudBookCacheLocation>>,
  {
    sourceProvider,
    entry,
    file,
    sourceUri,
  }: { sourceProvider: BookSourceProvider; entry: CloudFileEntry; file: File; sourceUri: string },
  progress: ProgressIndexEntry
): BookMetadata {
  return {
    pathHash: location.expectedPathHash,
    opfsKey: `raw_${location.expectedPathHash}_${entry.name}`,
    relativePath: location.localRelPath,
    fileName: entry.name,
    format: inferBookFormatFromFileName(entry.name) ?? 'fb2',
    title: progress.title || entry.name,
    authors: progress.author ? [progress.author] : [],
    genres: [],
    toc: [],
    chapterCount: Math.max(1, (progress.anchor?.chapterIndex ?? 0) + 1),
    totalChars: Math.max(1000, progress.fileSize ?? file.size),
    fileSize: progress.fileSize ?? file.size,
    isPinned: false,
    lastOpenedAt: getProgressLastOpenedAt(progress),
    addedAt: Date.now(),
    sourceId: sourceProvider.sourceId,
    sourceUri,
    syncBookId: progress.bookId,
    contentHash: progress.contentHash,
  };
}

async function cacheUploadedCover(
  file: File,
  zipCodepage: ZipCodepage,
  sourcePathKey: string,
  validateSource: () => boolean
) {
  const skipped = { updatedHistoryOrCache: false, cachedThumbnail: false };
  const coverBlob = await parseUploadedCover(file, zipCodepage);

  const contentHash = await computeSampledContentHash(file);
  if (!validateSource()) return skipped;
  const bookId = `bk_${contentHash.slice(0, 24)}`;
  if (!coverBlob) {
    await deleteCoverThumbnailForBook({ bookId, sourcePathKey }).catch(() => {});
    return skipped;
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
