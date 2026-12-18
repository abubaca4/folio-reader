import { linkCurrentEdition } from './import/localSource';
import type { IngestResult, ParseProgress, ZipBookEntry } from '@/parsers';
import { importBookStream } from '@/parsers/parserClient';
import { getPlatform } from '@/platform';
import { resolveChapterIndexForAnchor } from '@/reader/anchor';
import {
  CacheManager,
  formatSourceUri,
  getBookState,
  getPersistedProgressIndex,
  putBookState,
  syncUpdatedBookCoverThumbnail,
} from '@/storage';
import {
  computeSampledContentHash,
  getCloudSyncEngine,
  matchBookIdentity,
  type ProgressIndexEntry,
  upsertLocalProgressIndexForBook,
} from '@/sync';
import type { BookMetadata, ZipCodepage } from '@/types/book';

const ZIP_CODEPAGE_KEY = 'folio-reader-zip-codepage-v1';

export function loadSavedZipCodepage(): ZipCodepage {
  try {
    const val = window.localStorage?.getItem(ZIP_CODEPAGE_KEY);
    if (val === 'auto' || val === 'utf-8' || val === 'cp866' || val === 'windows-1251') {
      return val;
    }
  } catch {
    // Ignore storage read errors.
  }
  return 'auto';
}

export function saveZipCodepage(cp: ZipCodepage): void {
  try {
    window.localStorage?.setItem(ZIP_CODEPAGE_KEY, cp);
  } catch {
    // Ignore storage write errors.
  }
}

export interface LocalPromptMatchHint {
  item: {
    bookId?: string;
    percent: number;
    lastReadAt: number;
  };
  pinAfterImport?: boolean;
}

/**
 * Links an imported local book with its 3-tier sync/history identity (`contentHash` ->
 * `pathSuffix` -> `fileName`), restores any saved `ReadingAnchor` / bookmarks (online or
 * offline from local `progressIndex`), and ensures its `ProgressIndexEntry` is stored locally.
 */
export async function linkImportedLocalBook(
  initialMeta: BookMetadata,
  promptMatch: LocalPromptMatchHint | null = null
): Promise<BookMetadata> {
  let meta = initialMeta;
  let contentHash = meta.contentHash ?? '';
  if ((!contentHash || (meta.format !== 'txt' && !meta.archiveInnerPath)) && meta.opfsKey) {
    try {
      const blob = await getPlatform().fileStore.getFile(meta.opfsKey);
      if (blob) {
        contentHash = await computeSampledContentHash(blob);
      }
    } catch {
      // Ignore OPFS read errors for optional content hash computation.
    }
  }

  const syncEngine = getCloudSyncEngine();
  const idxList = syncEngine
    ? await syncEngine.getCachedOrLoadProgressIndex()
    : await getPersistedProgressIndex();

  const match =
    idxList.length > 0
      ? matchBookIdentity(idxList, {
          contentHash: contentHash || undefined,
          pathOrUri: meta.sourceUri ?? meta.relativePath,
          fileName: meta.fileName,
          archiveInnerPath: meta.archiveInnerPath,
          title: meta.title,
          author: meta.authors[0],
        })
      : null;

  const matchedBookId = match?.entry.bookId ?? promptMatch?.item.bookId ?? meta.syncBookId;
  const matchedIndexEntry: ProgressIndexEntry | undefined =
    match?.entry ?? (matchedBookId ? idxList.find((e) => e.bookId === matchedBookId) : undefined);

  const sourceUri =
    meta.sourceUri ??
    formatSourceUri({
      providerType: 'local',
      relativePath: meta.relativePath,
    });

  if (
    meta.syncBookId !== matchedBookId ||
    (contentHash && meta.contentHash !== contentHash) ||
    meta.sourceUri !== sourceUri
  ) {
    meta = {
      ...meta,
      syncBookId: matchedBookId,
      contentHash: contentHash || meta.contentHash,
      sourceUri,
    };
    meta = await linkCurrentEdition(meta);
  }

  const restoreOfflineFromEntry = async () => {
    if (
      !matchedIndexEntry ||
      (!matchedIndexEntry.anchor &&
        matchedIndexEntry.p <= 0 &&
        !matchedIndexEntry.bookmarks?.length &&
        !matchedIndexEntry.bookmarkTombstones)
    ) {
      return;
    }
    const existingLocal = await getBookState(meta.pathHash);
    const stateUpdatedAt = matchedIndexEntry.stateUpdatedAt ?? matchedIndexEntry.t;
    if (!existingLocal || stateUpdatedAt > existingLocal.updatedAt) {
      const resolvedAnchor = matchedIndexEntry.anchor
        ? {
            ...matchedIndexEntry.anchor,
            chapterIndex: resolveChapterIndexForAnchor(meta, matchedIndexEntry.anchor),
          }
        : undefined;
      await putBookState({
        pathHash: meta.pathHash,
        updatedAt: stateUpdatedAt,
        percent: matchedIndexEntry.p,
        anchor: resolvedAnchor,
        bookmarks: matchedIndexEntry.bookmarks,
        bookmarkTombstones: matchedIndexEntry.bookmarkTombstones,
        syncBookId: matchedBookId,
        perBookOverrides: matchedIndexEntry.perBookOverrides,
      });
    }
  };

  if (syncEngine && matchedBookId) {
    try {
      const pullRes = await syncEngine.pullOpenedBookState(meta, 0);
      if (pullRes.outcome === 'remote-adopted' && pullRes.state.anchor) {
        const resolvedCh = resolveChapterIndexForAnchor(meta, pullRes.state.anchor);
        if (resolvedCh !== pullRes.state.anchor.chapterIndex) {
          await putBookState({
            ...pullRes.state,
            anchor: { ...pullRes.state.anchor, chapterIndex: resolvedCh },
          });
        }
      } else if (pullRes.outcome === 'skipped') {
        await restoreOfflineFromEntry();
      }
    } catch {
      await restoreOfflineFromEntry();
    }
  } else if (matchedIndexEntry) {
    await restoreOfflineFromEntry();
  }

  if (promptMatch?.pinAfterImport) {
    const updated = await new CacheManager().setPinned(meta.pathHash, true);
    if (updated) meta = updated;
  } else if (meta.pathHash) {
    const existingState = await getBookState(meta.pathHash);
    if (!existingState && promptMatch?.item && promptMatch.item.percent > 0) {
      await putBookState({
        pathHash: meta.pathHash,
        updatedAt: promptMatch.item.lastReadAt || Date.now(),
        percent: promptMatch.item.percent,
        syncBookId: matchedBookId,
      });
    }
  }

  const latestState = await getBookState(meta.pathHash);
  await upsertLocalProgressIndexForBook(meta, latestState).catch(() => {});
  if (meta.textEncodingUpdatedAt) await syncEngine?.markProgressIndexDirty().catch(() => {});
  await syncUpdatedBookCoverThumbnail({ meta, prevMeta: initialMeta }).catch(() => {});

  return meta;
}

export interface ImportedArchiveChoice {
  opfsKey: string;
  archivePath: string;
  archiveName: string;
  entries: ZipBookEntry[];
}

export async function importSingleLocalFile(options: {
  file: File;
  zipCodepage: ZipCodepage;
  promptMatch?: LocalPromptMatchHint | null;
  onProgress?: (prog: ParseProgress) => void;
}): Promise<
  | { kind: 'book'; metadata: BookMetadata }
  | { kind: 'archive-directory'; archive: ImportedArchiveChoice }
> {
  const { file, zipCodepage, promptMatch = null, onProgress } = options;
  onProgress?.({ stage: 'reading', percent: 0 });
  const result: IngestResult = await importBookStream({
    relativePath: `local/${file.name}`,
    fileName: file.name,
    stream: file.stream(),
    totalSizeHint: file.size,
    zipCodepage,
    onProgress,
  });

  if (result.kind === 'archive-directory') {
    return {
      kind: 'archive-directory',
      archive: {
        opfsKey: result.opfsKey,
        archivePath: result.archivePath,
        archiveName: result.archiveName,
        entries: result.entries,
      },
    };
  }

  const linked = await linkImportedLocalBook(result.metadata, promptMatch);
  return { kind: 'book', metadata: linked };
}
