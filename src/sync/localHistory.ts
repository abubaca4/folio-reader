import { getPlatform } from '@/platform';
import {
  extractBlocksFromChapterHtml,
  resolveAnchorPositionInChapterHtml,
} from './replacement/context';
export { recalculateBookStateAfterReplace } from './replacement/positions';
import { ensureCoverThumbnailForBook } from '@/storage/coverThumbnails';
import { getBookMetadata, getChapter, getFolioDB } from '@/storage/db';
import { isSameCachedEdition } from '@/storage/replacement/commit';
import { formatSourceUri, parseSourceUri, stripLocalCloudCachePrefix } from '@/storage/providers';
import type { BookMetadata, BookStateRecord, ReadingAnchor } from '@/types/book';
import {
  computeSampledContentHash,
  matchBookIdentity,
  mergeProgressMetadata,
  normalizeFileName,
  normalizePathSuffix,
  type ProgressIndexEntry,
} from './bookIdentity';

import { mergeBookmarks } from './conflictResolution';

export interface HistorySnapshot {
  entries: ProgressIndexEntry[];
  tombstones: Record<string, number>;
}

/** Read/modify/write both halves in one transaction, including across tabs. */
export async function editLocalHistory(
  edit: (current: HistorySnapshot) => HistorySnapshot
): Promise<HistorySnapshot> {
  const tx = (await getFolioDB()).transaction('syncCache', 'readwrite');
  const [index, deleted] = await Promise.all([
    tx.store.get('progressIndex'),
    tx.store.get('tombstones'),
  ]);
  const next = edit({
    entries: (index?.value ?? []) as ProgressIndexEntry[],
    tombstones: (deleted?.value ?? {}) as Record<string, number>,
  });
  const updatedAt = Date.now();
  await tx.store.put({ key: 'progressIndex', value: next.entries, updatedAt });
  await tx.store.put({ key: 'tombstones', value: next.tombstones, updatedAt });
  await tx.done;
  return next;
}

/** A positional section id or a partial phrase alone cannot establish book identity. */
export async function findEditionAnchor(book: BookMetadata, anchor?: ReadingAnchor) {
  if (!anchor || (anchor.contextBefore + anchor.contextAfter).trim().length < 8) return;
  const preferred = (book.chapterIds ?? book.spineHrefs)?.indexOf(anchor.chapterId) ?? -1;
  const first = preferred >= 0 ? preferred : anchor.chapterIndex;
  // Read one cached chapter at a time. Never extract an entire EPUB for duplicate detection.
  for (let i = -1; i < book.chapterCount; i++) {
    if (i === first) continue;
    const index = i < 0 ? first : i;
    if (index < 0 || index >= book.chapterCount) continue;
    const chapter = await getChapter(book.pathHash, index);
    if (
      chapter &&
      resolveAnchorPositionInChapterHtml(extractBlocksFromChapterHtml(chapter.html), anchor, true)
        ?.matchedByContext
    )
      return chapter;
  }
}

function chapterTitles(toc: BookMetadata['toc']): string[] {
  return toc.flatMap((item) => [item.title.trim(), ...chapterTitles(item.children)]);
}

function compareEditionChapterOrder(previous: BookMetadata, candidate: BookMetadata) {
  if (previous.title !== candidate.title || previous.authors.join() !== candidate.authors.join())
    return;
  const oldTitles = chapterTitles(previous.toc);
  if (!oldTitles.length || oldTitles.some((title) => !title)) return;
  const titles = chapterTitles(candidate.toc);
  let matched = 0;
  for (const title of titles) if (title === oldTitles[matched]) matched++;
  if (matched !== oldTitles.length) return;
  return { appended: titles.length > oldTitles.length };
}

export async function isNewerBookEdition(
  previous: BookMetadata,
  candidate: BookMetadata,
  state?: BookStateRecord
) {
  if (candidate.contentHash && candidate.contentHash === previous.contentHash) return false;
  if (
    candidate.totalChars > previous.totalChars &&
    (await findEditionAnchor(candidate, state?.anchor))
  )
    return true;
  const chapterOrder = compareEditionChapterOrder(previous, candidate);
  if (!chapterOrder) return false;
  if (chapterOrder.appended) {
    return (
      candidate.chapterCount > previous.chapterCount && candidate.totalChars > previous.totalChars
    );
  }
  return (
    previous.chapterCount === candidate.chapterCount && isLaterRemoteVersion(previous, candidate)
  );
}

function isLaterRemoteVersion(previous: BookMetadata, candidate: BookMetadata): boolean {
  return (
    (candidate.remoteMtime ?? candidate.remoteLastModified ?? 0) >
      (previous.remoteMtime ?? previous.remoteLastModified ?? 0) &&
    !!(previous.remoteMtime || previous.remoteLastModified)
  );
}

export function getProviderTypeFromSourceId(sourceId?: string): string | undefined {
  if (!sourceId) return undefined;
  const idx = sourceId.indexOf(':');
  return (idx >= 0 ? sourceId.slice(0, idx) : sourceId).toLowerCase();
}

export function extractCleanRemotePath(
  meta: Pick<BookMetadata, 'relativePath' | 'sourceUri'>
): string {
  if (meta.sourceUri) {
    const parsed = parseSourceUri(meta.sourceUri);
    if (parsed) {
      return stripLocalCloudCachePrefix(parsed.relativePath);
    }
  }
  return stripLocalCloudCachePrefix(meta.relativePath);
}

export function buildCleanSourceUri(meta: BookMetadata): string {
  const providerType = getProviderTypeFromSourceId(meta.sourceId) ?? 'local';
  const cleanPath = extractCleanRemotePath(meta);
  if (meta.sourceUri) {
    const parsed = parseSourceUri(meta.sourceUri);
    if (parsed) {
      return formatSourceUri({
        providerType: parsed.providerType,
        accountLabel: parsed.accountLabel,
        relativePath: cleanPath,
      });
    }
  }
  return formatSourceUri({
    providerType,
    relativePath: cleanPath,
  });
}

function normalizeProgressIndexEntry(entry: ProgressIndexEntry): ProgressIndexEntry {
  if (!entry.sourceUri && !entry.pathSuffix) {
    return entry;
  }
  const parsedUri = entry.sourceUri ? parseSourceUri(entry.sourceUri) : null;
  const cleanSourceUri = parsedUri
    ? formatSourceUri({
        providerType: parsedUri.providerType,
        accountLabel: parsedUri.accountLabel,
        relativePath: stripLocalCloudCachePrefix(parsedUri.relativePath),
      })
    : entry.sourceUri;
  const cleanPathSuffix = cleanSourceUri
    ? normalizePathSuffix(cleanSourceUri)
    : entry.pathSuffix
      ? normalizePathSuffix(stripLocalCloudCachePrefix(entry.pathSuffix))
      : entry.pathSuffix;
  return {
    ...entry,
    sourceUri: cleanSourceUri,
    pathSuffix: cleanPathSuffix,
  };
}

export function sortProgressIndexEntries(
  entries: readonly ProgressIndexEntry[]
): ProgressIndexEntry[] {
  return entries.map(normalizeProgressIndexEntry).sort((a, b) => (b.t || 0) - (a.t || 0));
}

function buildTextEncodingFields(meta: BookMetadata, contentHash: string) {
  if (meta.format !== 'txt' || !contentHash || meta.contentHash !== contentHash) return {};
  return {
    textEncoding: meta.textEncodingUpdatedAt ? meta.textEncoding : undefined,
    textEncodingUpdatedAt: meta.textEncodingUpdatedAt,
    textEncodingFingerprint: meta.textEncodingFingerprint,
  };
}

export function buildLocalProgressIndexEntry(
  meta: BookMetadata,
  state: BookStateRecord | undefined,
  bookId: string,
  contentHash: string
): ProgressIndexEntry {
  const providerType = getProviderTypeFromSourceId(meta.sourceId);
  const providerHashes =
    meta.providerHash && providerType ? { [providerType]: meta.providerHash } : undefined;
  const sourceUri = buildCleanSourceUri(meta);

  return {
    bookId,
    contentHash,
    pathSuffix: normalizePathSuffix(sourceUri),
    fileName: normalizeFileName(meta.fileName),
    sourceUri,
    sourceId: meta.sourceId || undefined,
    providerHashes,
    format: meta.format,
    archiveInnerPath: meta.archiveInnerPath,
    ...buildTextEncodingFields(meta, contentHash),
    fileSize: meta.fileSize > 0 ? meta.fileSize : undefined,
    title: meta.title || undefined,
    author: meta.authors[0] || undefined,
    ...buildReadingStateFields(meta, state),
  };
}

function buildReadingStateFields(meta: BookMetadata, state?: BookStateRecord) {
  return {
    p: Math.round((state?.percent ?? 0) * 100) / 100,
    t: Math.max(meta.lastOpenedAt || 0, state?.updatedAt || 0, meta.addedAt || 0),
    lastOpenedAt: meta.lastOpenedAt,
    anchor: state?.anchor,
    stateUpdatedAt: state?.updatedAt ?? 0,
    bookmarks: state?.bookmarks,
    bookmarkTombstones: state?.bookmarkTombstones,
    perBookOverrides: state?.perBookOverrides,
  };
}

export async function readLocalContentHash(
  meta: BookMetadata,
  fileStore = getPlatform().fileStore
): Promise<string> {
  if (meta.contentHash) return meta.contentHash;
  if (!meta.opfsKey) return '';
  try {
    const blob = await fileStore.getFile(meta.opfsKey);
    if (blob) return await computeSampledContentHash(blob);
  } catch {
    // Fall back to pathHash below if OPFS blob is unavailable.
  }
  return '';
}

export function resolveLocalHistoryId(
  entries: readonly ProgressIndexEntry[],
  meta: BookMetadata,
  contentHash: string,
  sourceUri: string
) {
  const match = matchBookIdentity(entries, {
    contentHash: contentHash || undefined,
    providerHash: meta.providerHash,
    providerHashKey: meta.sourceId ?? getProviderTypeFromSourceId(meta.sourceId),
    pathOrUri: sourceUri,
    fileName: meta.fileName,
    archiveInnerPath: meta.archiveInnerPath,
    title: meta.title,
    author: meta.authors[0],
  });
  const currentId = meta.syncBookId;
  const generatedId = () => `bk_${(contentHash || meta.pathHash).slice(0, 24)}`;
  if (match?.tier === 'contentHash' && contentHash && match.entry.bookId !== currentId) {
    // Adopt the newest same-hash identity over an ID assigned before the hash was known.
    return {
      bookId: match.entry.bookId || generatedId(),
      loserEntry: currentId ? entries.find((entry) => entry.bookId === currentId) : undefined,
    };
  }
  return {
    bookId: currentId || match?.entry.bookId || generatedId(),
  };
}

function preserveLocalHistoryState(next: ProgressIndexEntry, previous: ProgressIndexEntry) {
  return {
    ...next,
    p: previous.p,
    t: Math.max(next.t, previous.t),
    anchor: previous.anchor ?? next.anchor,
    stateUpdatedAt: previous.stateUpdatedAt ?? previous.t,
    bookmarks: previous.bookmarks,
    bookmarkTombstones: previous.bookmarkTombstones,
    perBookOverrides: previous.perBookOverrides ?? next.perBookOverrides,
  };
}

export function hasLocalIdentityChanged(
  meta: BookMetadata,
  bookId: string,
  contentHash: string,
  sourceUri: string
): boolean {
  return (
    meta.syncBookId !== bookId ||
    (!!contentHash && meta.contentHash !== contentHash) ||
    meta.sourceUri !== sourceUri
  );
}

function mergeLocalHistoryMetadata(
  next: ProgressIndexEntry,
  previous: (ProgressIndexEntry | undefined)[]
) {
  for (const entry of previous) {
    if (entry) Object.assign(next, mergeBookmarks(entry, next), mergeProgressMetadata(next, entry));
  }
}

/**
 * Always persists an opened book's lightweight history/progress entry into the local
 * IndexedDB `progressIndex` store — regardless of whether a cloud `SyncProvider` is connected —
 * so clearing cached book binaries never erases reading history or saved positions.
 */
export async function upsertLocalProgressIndexForBook(
  bookOrHash: string | BookMetadata,
  explicitState?: BookStateRecord,
  options?: { skipMetaWrite?: boolean }
): Promise<ProgressIndexEntry | null> {
  const meta = typeof bookOrHash === 'string' ? await getBookMetadata(bookOrHash) : bookOrHash;
  if (!meta) return null;
  const db = await getFolioDB();
  const contentHash = await readLocalContentHash(meta);
  const entry = await persistLocalProgress(
    db,
    meta,
    contentHash,
    explicitState,
    options?.skipMetaWrite
  );
  if (entry && !options?.skipMetaWrite && entry.meta.coverAssetId) {
    await ensureCoverThumbnailForBook(entry.meta, entry.progress.bookId).catch(() => null);
  }
  return entry?.progress ?? null;
}

async function persistLocalProgress(
  db: Awaited<ReturnType<typeof getFolioDB>>,
  meta: BookMetadata,
  contentHash: string,
  explicitState: BookStateRecord | undefined,
  skipMetaWrite: boolean | undefined
) {
  const tx = db.transaction(['books', 'states', 'syncCache'], 'readwrite');
  const [latest, storedState, index, deletionRow] = await Promise.all([
    tx.objectStore('books').get(meta.pathHash),
    tx.objectStore('states').get(meta.pathHash),
    tx.objectStore('syncCache').get('progressIndex'),
    tx.objectStore('syncCache').get('tombstones'),
  ]);
  if (!isSameCachedEdition(meta, latest) || latest.cachedWithoutReading) return null;
  meta = latest;
  contentHash = latest.contentHash || contentHash;
  const state = storedState ?? explicitState;
  const existingList = (index?.value ?? []) as ProgressIndexEntry[];
  const sourceUri = buildCleanSourceUri(meta);
  const { bookId, loserEntry } = resolveLocalHistoryId(existingList, meta, contentHash, sourceUri);

  const updatedMeta = {
    ...latest,
    syncBookId: bookId,
    contentHash: contentHash || meta.contentHash,
    sourceUri,
  };
  if (!skipMetaWrite && hasLocalIdentityChanged(meta, bookId, contentHash, sourceUri)) {
    await tx.objectStore('books').put(updatedMeta);
  }

  const prevEntry = existingList.find((e) => e.bookId === bookId);
  const nextEntry = buildNextLocalProgress(updatedMeta, state, bookId, contentHash, prevEntry);

  const deletions = (deletionRow?.value ?? {}) as Record<string, number>;
  if (deletions[bookId] !== undefined && nextEntry.t <= deletions[bookId]!) return null;
  mergeLocalHistoryMetadata(nextEntry, [prevEntry, loserEntry]);
  const filtered = existingList.filter(
    (e) => e.bookId !== bookId && e.bookId !== loserEntry?.bookId
  );
  filtered.push(nextEntry);
  const sorted = sortProgressIndexEntries(filtered);
  await tx
    .objectStore('syncCache')
    .put({ key: 'progressIndex', value: sorted, updatedAt: Date.now() });
  await tx.done;
  return { progress: nextEntry, meta };
}

function buildNextLocalProgress(
  meta: BookMetadata,
  state: BookStateRecord | undefined,
  bookId: string,
  contentHash: string,
  previous: ProgressIndexEntry | undefined
) {
  const next = buildLocalProgressIndexEntry(
    meta,
    state,
    bookId,
    contentHash || previous?.contentHash || ''
  );
  // If the local state row was evicted, preserve richer existing progress.
  return !state && previous ? preserveLocalHistoryState(next, previous) : next;
}

export async function removeLocalProgressIndexEntries(params: {
  bookId?: string;
  sourceUri?: string;
  pathSuffix?: string;
}): Promise<boolean> {
  const targetBookId = params.bookId?.trim();
  const targetUri = params.sourceUri?.trim();
  const targetSuffix = params.pathSuffix?.trim().toLowerCase();
  if (!targetBookId && !targetUri && !targetSuffix) return false;

  let changed = false;
  await editLocalHistory(({ entries, tombstones }) => {
    const next = entries.filter(
      (entry) =>
        !(
          (targetBookId && entry.bookId === targetBookId) ||
          (targetUri && entry.sourceUri === targetUri) ||
          (!targetBookId &&
            !targetUri &&
            targetSuffix &&
            entry.pathSuffix.toLowerCase() === targetSuffix)
        )
    );
    changed = next.length !== entries.length;
    return { entries: next, tombstones };
  });
  return changed;
}
