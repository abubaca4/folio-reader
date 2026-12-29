import type { BookMetadata, BookStateRecord } from '@/types/book';
import type { ProgressIndexEntry } from '@/sync/bookIdentity';
import { getFolioDB } from './schema';
import { collectTimestamps } from './syncCache';
import { notifyCoverThumbnailsUpdated } from './assets';
import {
  advanceProgressIndexRevision,
  SYNC_CACHE_INDEX_IDB_KEY,
  SYNC_CACHE_TOMBSTONES_IDB_KEY,
} from './syncCacheKeys';

interface BookByteCursor<Record> {
  value: Record;
  continue(): Promise<BookByteCursor<Record> | null>;
}

async function countBookBytes<Record extends { pathHash: string }>(
  cursor: BookByteCursor<Record> | null,
  measure: (record: Record) => number,
  addBytes: (pathHash: string, bytes: number) => void
): Promise<void> {
  while (cursor) {
    const record = cursor.value;
    addBytes(record.pathHash, measure(record));
    cursor = await cursor.continue();
  }
}

function markupBytes(record: { html?: string; title?: string }): number {
  return ((record.html?.length ?? 0) + (record.title?.length ?? 0)) * 2;
}

export async function estimateParsedBooksContentBytes(): Promise<Map<string, number>> {
  const db = await getFolioDB();
  const perBook = new Map<string, number>();
  const addBytes = (pathHash: string, bytes: number) => {
    if (!pathHash || bytes <= 0) return;
    perBook.set(pathHash, (perBook.get(pathHash) ?? 0) + bytes);
  };

  const tx = db.transaction(['chapters', 'footnotes', 'assets'], 'readonly');

  await countBookBytes(await tx.objectStore('chapters').openCursor(), markupBytes, addBytes);
  await countBookBytes(await tx.objectStore('footnotes').openCursor(), markupBytes, addBytes);
  await countBookBytes(
    await tx.objectStore('assets').openCursor(),
    (record) => record.data?.byteLength ?? record.blob?.size ?? 0,
    addBytes
  );

  await tx.done;
  return perBook;
}

function serializedLocalBytes(rows: unknown[]): number {
  return rows.reduce<number>((bytes, row) => bytes + JSON.stringify(row).length * 2, 0);
}

function jsonUtf8Bytes(value: unknown): number {
  return new TextEncoder().encode(JSON.stringify(value)).byteLength;
}

function countReadingStates(
  states: BookStateRecord[],
  books: BookMetadata[],
  progressEntries: ProgressIndexEntry[],
  tombstones: Record<string, number>
): number {
  const countedBookIds = new Set<string>();
  for (const entry of progressEntries) {
    if (!entry || typeof entry.bookId !== 'string') continue;
    const delTs = tombstones[entry.bookId];
    if (typeof delTs === 'number' && entry.t <= delTs) continue;
    countedBookIds.add(entry.bookId);
  }
  const syncIdByPathHash = new Map<string, string>();
  for (const book of books) {
    if (book.syncBookId) syncIdByPathHash.set(book.pathHash, book.syncBookId);
  }
  let count = countedBookIds.size;
  for (const state of states) {
    const syncId = syncIdByPathHash.get(state.pathHash);
    if (!syncId || !countedBookIds.has(syncId)) count += 1;
  }
  return count;
}

function estimateLocalSettingsBytes(): number {
  let bytes = 0;
  try {
    if (typeof window !== 'undefined' && typeof window.localStorage?.getItem === 'function') {
      for (const key of [
        'folio-reader-settings-v1',
        'folio-reader-device-settings-v1',
        'folio-reader-lang-v1',
      ]) {
        const value = window.localStorage.getItem(key);
        if (value) bytes += value.length * 2;
      }
    }
  } catch {
    // Ignore localStorage access errors.
  }
  return bytes;
}

export async function estimateAppServiceData(): Promise<{
  readingStatesCount: number;
  readingStatesBytes: number;
  customAssetsCount: number;
  customAssetsBytes: number;
  coverThumbnailsCount: number;
  coverThumbnailsBytes: number;
}> {
  const db = await getFolioDB();
  const [states, queue, customAssets, coverThumbnails, books, progressRow, tombstonesRow] =
    await Promise.all([
      db.getAll('states'),
      db.getAll('syncQueue'),
      db.getAll('customAssets'),
      db.getAll('coverThumbnails'),
      db.getAll('books'),
      db.get('syncCache', SYNC_CACHE_INDEX_IDB_KEY),
      db.get('syncCache', SYNC_CACHE_TOMBSTONES_IDB_KEY),
    ]);

  const rawTombstones = tombstonesRow?.value;
  const hasTombstones = !!rawTombstones && typeof rawTombstones === 'object';
  const tombstones = hasTombstones ? collectTimestamps(rawTombstones) : {};
  const progressEntries = Array.isArray(progressRow?.value)
    ? (progressRow.value as ProgressIndexEntry[])
    : [];
  const readingStatesBytes =
    serializedLocalBytes(states) +
    serializedLocalBytes(queue) +
    (hasTombstones ? jsonUtf8Bytes(tombstones) : 0) +
    (progressEntries.length > 0 ? jsonUtf8Bytes(progressEntries) : 0) +
    estimateLocalSettingsBytes();

  return {
    readingStatesCount: countReadingStates(states, books, progressEntries, tombstones),
    readingStatesBytes,
    customAssetsCount: customAssets.length,
    customAssetsBytes: customAssets.reduce(
      (total, asset) => total + (asset.data?.byteLength ?? asset.blob?.size ?? 0),
      0
    ),
    coverThumbnailsCount: coverThumbnails.length,
    coverThumbnailsBytes: coverThumbnails.reduce(
      (total, thumbnail) => total + (thumbnail.blob?.size ?? thumbnail.data?.byteLength ?? 0),
      0
    ),
  };
}

/**
 * Clears reading progress (`states`), sync queue, custom assets (`customAssets`), and cover
 * thumbnails (`coverThumbnails`) while leaving cached books (`books`, `chapters`, `footnotes`,
 * `assets`, OPFS) untouched.
 */
export async function clearAppServiceData(): Promise<void> {
  const db = await getFolioDB();
  const tx = db.transaction(
    ['states', 'syncQueue', 'customAssets', 'coverThumbnails', 'partialDownloads', 'syncCache'],
    'readwrite'
  );
  await Promise.all([
    tx.objectStore('states').clear(),
    tx.objectStore('syncQueue').clear(),
    tx.objectStore('customAssets').clear(),
    tx.objectStore('coverThumbnails').clear(),
    tx.objectStore('partialDownloads').clear(),
    tx.objectStore('syncCache').delete(SYNC_CACHE_INDEX_IDB_KEY),
    tx.objectStore('syncCache').delete(SYNC_CACHE_TOMBSTONES_IDB_KEY),
  ]);
  await tx.done;
  advanceProgressIndexRevision();
  notifyCoverThumbnailsUpdated();
}
