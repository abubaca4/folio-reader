import { getPlatform } from '@/platform';
import { resolveChapterIndexForAnchor } from '@/reader/anchor';
import { CacheManager } from '@/storage/cacheManager';
import { syncUpdatedBookCoverThumbnail } from '@/storage/coverThumbnails';
import { getBookState, getPersistedProgressIndex, putBookState } from '@/storage/db';
import { formatSourceUri } from '@/storage/providers';
import {
  computeSampledContentHash,
  matchBookIdentity,
  type ProgressIndexEntry,
} from '@/sync/bookIdentity';
import { getCloudSyncEngine } from '@/sync/currentEngine';
import { upsertLocalProgressIndexForBook } from '@/sync/localHistory';
import type { BookMetadata, ZipCodepage } from '@/types/book';
import type { ZipBookEntry } from '../archive/zipArchive';
import type { IngestResult, ParseProgress } from '../core/contracts';
import { importBookStream } from './client';
import { linkCurrentEdition } from './localSource';

export interface LocalPromptMatchHint {
  item: {
    bookId?: string;
    percent: number;
    lastReadAt: number;
  };
  pinAfterImport?: boolean;
}

async function findContentHash(meta: BookMetadata) {
  const existing = meta.contentHash ?? '';
  if (!meta.opfsKey || (existing && (meta.format === 'txt' || meta.archiveInnerPath))) {
    return existing;
  }
  try {
    const blob = await getPlatform().fileStore.getFile(meta.opfsKey);
    if (blob) return await computeSampledContentHash(blob);
  } catch {
    // The hash supplements identity matching when the source is readable.
  }
  return existing;
}

async function matchLocalEdition(
  meta: BookMetadata,
  index: ProgressIndexEntry[],
  contentHash: string,
  promptMatch: LocalPromptMatchHint | null
) {
  const match = matchBookIdentity(index, {
    contentHash: contentHash || undefined,
    pathOrUri: meta.sourceUri ?? meta.relativePath,
    fileName: meta.fileName,
    archiveInnerPath: meta.archiveInnerPath,
    title: meta.title,
    author: meta.authors[0],
  });
  const bookId = match?.entry.bookId ?? promptMatch?.item.bookId ?? meta.syncBookId;
  const entry = match?.entry ?? (bookId ? index.find((item) => bookId === item.bookId) : undefined);
  const hash = contentHash || meta.contentHash;
  const sourceUri =
    meta.sourceUri ??
    formatSourceUri({
      providerType: 'local',
      relativePath: meta.relativePath,
    });
  if (meta.syncBookId !== bookId || meta.contentHash !== hash || meta.sourceUri !== sourceUri) {
    meta = await linkCurrentEdition({
      ...meta,
      syncBookId: bookId,
      sourceUri,
      contentHash: hash,
    });
  }
  return { meta, entry, bookId };
}

async function restoreOffline(
  meta: BookMetadata,
  bookId: string | undefined,
  entry: ProgressIndexEntry | undefined
) {
  if (
    !entry ||
    (!entry.anchor && entry.p <= 0 && !entry.bookmarks?.length && !entry.bookmarkTombstones)
  ) {
    return;
  }
  const existing = await getBookState(meta.pathHash);
  const updatedAt = entry.stateUpdatedAt ?? entry.t;
  if (existing && !(updatedAt > existing.updatedAt)) return;
  const anchor = entry.anchor && {
    ...entry.anchor,
    chapterIndex: resolveChapterIndexForAnchor(meta, entry.anchor),
  };
  await putBookState({
    pathHash: meta.pathHash,
    updatedAt,
    percent: entry.p,
    anchor,
    bookmarks: entry.bookmarks,
    bookmarkTombstones: entry.bookmarkTombstones,
    syncBookId: bookId,
    perBookOverrides: entry.perBookOverrides,
  });
}

async function restoreHistory(
  meta: BookMetadata,
  bookId: string | undefined,
  entry: ProgressIndexEntry | undefined,
  engine: ReturnType<typeof getCloudSyncEngine>
) {
  if (engine && bookId) {
    try {
      const pulled = await engine.pullOpenedBookState(meta, 0);
      if (pulled.outcome === 'remote-adopted' && pulled.state.anchor) {
        const chapterIndex = resolveChapterIndexForAnchor(meta, pulled.state.anchor);
        if (chapterIndex !== pulled.state.anchor.chapterIndex) {
          await putBookState({
            ...pulled.state,
            anchor: { ...pulled.state.anchor, chapterIndex },
          });
        }
      }
      if (pulled.outcome !== 'skipped') return;
      await restoreOffline(meta, bookId, entry);
      return;
    } catch {
      await restoreOffline(meta, bookId, entry);
      return;
    }
  }
  await restoreOffline(meta, bookId, entry);
}

async function applyPromptMatch(
  meta: BookMetadata,
  bookId: string | undefined,
  promptMatch: LocalPromptMatchHint | null
) {
  if (promptMatch?.pinAfterImport) {
    return (await new CacheManager().setPinned(meta.pathHash, true)) ?? meta;
  }
  if (meta.pathHash) {
    const existing = await getBookState(meta.pathHash);
    const item = promptMatch?.item;
    if (!existing && item && item.percent > 0) {
      await putBookState({
        pathHash: meta.pathHash,
        updatedAt: item.lastReadAt || Date.now(),
        percent: item.percent,
        syncBookId: bookId,
      });
    }
  }
  return meta;
}

/** Link local identity and restore reading state from the synced or cached index. */
export async function linkImportedLocalBook(
  initialMeta: BookMetadata,
  promptMatch: LocalPromptMatchHint | null = null
): Promise<BookMetadata> {
  const contentHash = await findContentHash(initialMeta);
  const engine = getCloudSyncEngine();
  const index = engine
    ? await engine.getCachedOrLoadProgressIndex()
    : await getPersistedProgressIndex();

  const { meta, entry, bookId } = await matchLocalEdition(
    initialMeta,
    index,
    contentHash,
    promptMatch
  );
  await restoreHistory(meta, bookId, entry, engine);
  const updated = await applyPromptMatch(meta, bookId, promptMatch);
  const latestState = await getBookState(updated.pathHash);
  await upsertLocalProgressIndexForBook(updated, latestState).catch(() => {});
  if (updated.textEncodingUpdatedAt) await engine?.markProgressIndexDirty().catch(() => {});
  await syncUpdatedBookCoverThumbnail({ meta: updated, prevMeta: initialMeta }).catch(() => {});
  return updated;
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
