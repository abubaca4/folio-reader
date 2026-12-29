import type { BookMetadata } from '@/types/book';
import { getFileExtensionLabel } from '../fileExtensionLabel';
import { useCallback, useEffect, useMemo, useState } from 'preact/hooks';
import { useI18n } from '@/i18n';
import {
  type CoverThumbnailRecord,
  getAllCoverThumbnails,
  listPartialDownloadsForAccount,
  normalizeCachedDirectoryPath,
  type PartialDownloadRecord,
  resolveCanonicalBookThumbnailId,
  subscribeCoverThumbnailsUpdated,
} from '@/storage';
import {
  stripLocalCloudCachePrefix,
  type BookSourceProvider,
  type CloudFileEntry,
} from '@/storage/providers';
import {
  buildCloudSourcePathKey,
  getCloudFileCacheSourceId,
  hasRemoteBookVersionChanged,
  matchesCloudCachedAccount,
  mayMatchCloudBookByPath,
  matchBookIdentity,
  matchRemoteEntryProgress,
  type MetadataCatalogEntry,
  type ProgressIndexEntry,
} from '@/sync';
import { formatShortDate } from '@/utils/formatBytes';

export function useCloudEntryMetadata({
  sourceProvider,
  cachedBooks,
  progressIndex,
  partialRefreshNonce,
  displayedEntries,
  catalogByLowerPath,
}: {
  sourceProvider: BookSourceProvider;
  cachedBooks: BookMetadata[];
  progressIndex: readonly ProgressIndexEntry[];
  partialRefreshNonce: number;
  displayedEntries: CloudFileEntry[];
  catalogByLowerPath: Map<string, MetadataCatalogEntry>;
}) {
  const { t } = useI18n();
  const { thumbRecordsById, thumbRecordsBySourcePath, partialsByRemotePath } = useCloudEntryCache(
    sourceProvider,
    cachedBooks,
    progressIndex,
    partialRefreshNonce
  );
  const { cachedByRelativePath, matchFileEntry } = useCloudEntryMatches(
    sourceProvider,
    cachedBooks,
    progressIndex,
    thumbRecordsBySourcePath
  );
  const thumbUrlsById = useCloudCoverUrls(
    displayedEntries,
    thumbRecordsById,
    thumbRecordsBySourcePath,
    matchFileEntry
  );
  const getEntryMetaInfo = (entry: CloudFileEntry) => {
    if (entry.isFolder) {
      return {
        cachedMeta: undefined,
        hasRemoteUpdate: false,
        catMeta: undefined as MetadataCatalogEntry | undefined,
        thumbUrl: undefined as string | undefined,
        resumePct: null as number | null,
        pct: null as number | null,
        typeLabel: t('library.typeFolder'),
        dateLabel: formatShortDate(entry.mtime),
      };
    }
    const normLower = normalizeCachedDirectoryPath(entry.relativePath).toLowerCase();
    const catMeta = catalogByLowerPath.get(normLower);
    const { cachedMeta, progressMatch, matchedBookId } = matchFileEntry(entry);
    const hasRemoteUpdate = Boolean(cachedMeta && hasRemoteBookVersionChanged(cachedMeta, entry));
    const partialRec = !cachedMeta
      ? partialsByRemotePath.get(normalizeCachedDirectoryPath(entry.relativePath).toLowerCase())
      : undefined;
    const effectiveTotal = partialRec?.totalSize || entry.size || 0;
    const resumePct =
      partialRec && partialRec.downloadedBytes > 0 && effectiveTotal > 0
        ? Math.min(99, Math.round((partialRec.downloadedBytes / effectiveTotal) * 100))
        : null;
    const thumbUrl = matchedBookId ? thumbUrlsById[matchedBookId] : undefined;
    const pct = progressMatch ? Math.round(progressMatch.entry.p * 10) / 10 : null;
    return {
      cachedMeta,
      hasRemoteUpdate,
      catMeta,
      thumbUrl,
      resumePct,
      pct,
      typeLabel: getFileExtensionLabel(entry.name),
      dateLabel: formatShortDate(entry.mtime),
    };
  };

  return { cachedByRelativePath, getEntryMetaInfo };
}

function useCloudEntryCache(
  sourceProvider: BookSourceProvider,
  cachedBooks: BookMetadata[],
  progressIndex: readonly ProgressIndexEntry[],
  partialRefreshNonce: number
) {
  const [thumbRecordsById, setThumbRecordsById] = useState<Map<string, CoverThumbnailRecord>>(
    () => new Map()
  );
  const [thumbRecordsBySourcePath, setThumbRecordsBySourcePath] = useState<
    Map<string, CoverThumbnailRecord>
  >(() => new Map());
  const [thumbRev, setThumbRev] = useState(0);
  const [partialsByRemotePath, setPartialsByRemotePath] = useState<
    Map<string, PartialDownloadRecord>
  >(() => new Map());
  const fileCacheSourceId = getCloudFileCacheSourceId(sourceProvider);

  useEffect(() => {
    return subscribeCoverThumbnailsUpdated(() => {
      setThumbRev((r) => r + 1);
    });
  }, []);

  useEffect(() => {
    let active = true;
    void listPartialDownloadsForAccount(fileCacheSourceId)
      .then((rows) => {
        if (!active) return;
        const next = new Map<string, PartialDownloadRecord>();
        for (const row of rows) {
          if (row.downloadedBytes > 0) {
            next.set(normalizeCachedDirectoryPath(row.remotePath).toLowerCase(), row);
          }
        }
        setPartialsByRemotePath(next);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [fileCacheSourceId, cachedBooks, partialRefreshNonce]);

  useEffect(() => {
    let active = true;
    void getAllCoverThumbnails()
      .then((rows) => {
        if (!active) return;
        const byId = new Map<string, CoverThumbnailRecord>();
        const bySourcePath = new Map<string, CoverThumbnailRecord>();
        for (const row of rows) {
          byId.set(row.bookId, row);
          if (row.sourcePathKey) {
            bySourcePath.set(row.sourcePathKey.toLowerCase(), row);
          }
        }
        setThumbRecordsById(byId);
        setThumbRecordsBySourcePath(bySourcePath);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [cachedBooks, progressIndex, thumbRev]);

  return { thumbRecordsById, thumbRecordsBySourcePath, partialsByRemotePath };
}

function useCloudCoverUrls(
  displayedEntries: CloudFileEntry[],
  thumbRecordsById: Map<string, CoverThumbnailRecord>,
  thumbRecordsBySourcePath: Map<string, CoverThumbnailRecord>,
  matchFileEntry: (entry: CloudFileEntry) => {
    matchedBookId?: string;
    sourcePathRec?: CoverThumbnailRecord;
  }
) {
  const [thumbUrlsById, setThumbUrlsById] = useState<Record<string, string>>({});

  useEffect(() => {
    const createdUrls: string[] = [];
    const nextUrls: Record<string, string> = {};
    if (thumbRecordsById.size > 0 || thumbRecordsBySourcePath.size > 0) {
      for (const entry of displayedEntries) {
        if (entry.isFolder) continue;
        const { matchedBookId, sourcePathRec } = matchFileEntry(entry);
        if (!matchedBookId || nextUrls[matchedBookId]) continue;
        const rec = thumbRecordsById.get(matchedBookId) ?? sourcePathRec;
        if (rec?.blob) {
          const objUrl = URL.createObjectURL(rec.blob);
          createdUrls.push(objUrl);
          nextUrls[matchedBookId] = objUrl;
        }
      }
    }
    setThumbUrlsById(nextUrls);
    return () => {
      for (const url of createdUrls) {
        URL.revokeObjectURL(url);
      }
    };
  }, [displayedEntries, thumbRecordsById, thumbRecordsBySourcePath, matchFileEntry]);

  return thumbUrlsById;
}

function useCloudEntryMatches(
  sourceProvider: BookSourceProvider,
  cachedBooks: BookMetadata[],
  progressIndex: readonly ProgressIndexEntry[],
  thumbRecordsBySourcePath: Map<string, CoverThumbnailRecord>
) {
  const cachedByRelativePath = useMemo(() => {
    const map = new Map<string, BookMetadata>();
    const prefix = `cloud/${sourceProvider.sourceId}/`.toLowerCase();
    for (const book of cachedBooks) {
      if (!matchesCloudCachedAccount(sourceProvider, book.sourceUri)) continue;
      const basePath = book.relativePath.split('::')[0]!.toLowerCase();
      if (book.sourceId === sourceProvider.sourceId || basePath.startsWith(prefix)) {
        map.set(stripLocalCloudCachePrefix(basePath), book);
      }
    }
    return map;
  }, [cachedBooks, sourceProvider]);

  const cachedByNameAndSize = useMemo(() => {
    const map = new Map<string, BookMetadata>();
    for (const book of cachedBooks) {
      if (!mayMatchCloudBookByPath(sourceProvider, book)) continue;
      if (book.fileName && book.fileSize > 0) {
        const key = `${book.fileName.trim().toLowerCase()}::${book.fileSize}`;
        if (!map.has(key)) {
          map.set(key, book);
        }
      }
    }
    return map;
  }, [cachedBooks, sourceProvider]);

  const matchingPathProgress = useMemo(
    () => progressIndex.filter((entry) => mayMatchCloudBookByPath(sourceProvider, entry)),
    [progressIndex, sourceProvider]
  );

  const matchFileEntry = useCallback(
    (entry: CloudFileEntry) => {
      const cachedMeta = cachedByRelativePath.get(entry.relativePath.toLowerCase());
      const sizeBook =
        cachedMeta ??
        (entry.size > 0
          ? cachedByNameAndSize.get(`${entry.name.trim().toLowerCase()}::${entry.size}`)
          : undefined);
      const progressMatch =
        matchRemoteEntryProgress(matchingPathProgress, {
          relativePath: entry.relativePath,
          name: entry.name,
          size: entry.size,
          providerHash: entry.providerHash,
          providerHashKey: sourceProvider.sourceId,
        }) ??
        (sizeBook
          ? matchBookIdentity(progressIndex, {
              contentHash: sizeBook.contentHash,
              fileName: entry.name,
              fileSize: entry.size,
              title: sizeBook.title,
              author: sizeBook.authors[0],
            })
          : null);
      const sourcePathRec = thumbRecordsBySourcePath.get(
        buildCloudSourcePathKey(sourceProvider, entry.relativePath)
      );
      const matchedBookId =
        cachedMeta?.syncBookId ??
        progressMatch?.entry.bookId ??
        (sizeBook ? resolveCanonicalBookThumbnailId(sizeBook) : undefined) ??
        sourcePathRec?.bookId;
      return { cachedMeta, progressMatch, sourcePathRec, matchedBookId };
    },
    [
      cachedByRelativePath,
      cachedByNameAndSize,
      matchingPathProgress,
      progressIndex,
      sourceProvider,
      thumbRecordsBySourcePath,
    ]
  );

  return { cachedByRelativePath, matchFileEntry };
}
