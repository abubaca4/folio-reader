import { type DBSchema, type IDBPDatabase, openDB } from 'idb';
import type { LocalFileStore } from '@/platform/types';
import type {
  AssetRecord,
  BookMetadata,
  BookStateRecord,
  ChapterRecord,
  FootnoteRecord,
  SyncQueueItem,
} from '@/types/book';

import type { CustomAssetRecord } from '@/types/reader';
import type { ProgressIndexEntry } from '@/sync/bookIdentity';
import { type CloudFileEntry, normalizeRelativePosixPath } from './providers';

export interface SyncCacheRecord {
  key: string;
  value: unknown;
  updatedAt: number;
}

export interface CachedDirectoryRecord {
  cacheKey: string;
  accountId: string;
  normalizedPath: string;
  entries: CloudFileEntry[];
  updatedAt: number;
  folderEtag?: string;
  folderMtime?: number;
}

export interface RawFileFallbackRecord {
  key: string;
  data: ArrayBuffer;
  updatedAt: number;
}

export interface CoverThumbnailRecord {
  bookId: string;
  sourcePathKey?: string;
  blob?: Blob;
  data?: ArrayBuffer;
  mimeType: 'image/webp' | 'image/jpeg' | string;
  width: number;
  height: number;
  updatedAt: number;
}

export interface PartialDownloadRecord {
  key: string;
  accountId: string;
  remotePath: string;
  partOpfsKey: string;
  totalSize: number;
  downloadedBytes: number;
  etag?: string;
  rev?: string;
  lastModified?: number;
  updatedAt: number;
}

export const PARTIAL_DOWNLOAD_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

export interface FolioDBSchema extends DBSchema {
  books: {
    key: string;
    value: BookMetadata;
    indexes: {
      'by-lastOpenedAt': number;
      'by-isPinned': number;
      'by-opfsKey': string;
    };
  };
  chapters: {
    key: [string, number];
    value: ChapterRecord;
    indexes: {
      'by-pathHash': string;
    };
  };
  footnotes: {
    key: [string, string];
    value: FootnoteRecord;
    indexes: {
      'by-pathHash': string;
    };
  };
  assets: {
    key: [string, string];
    value: AssetRecord;
    indexes: {
      'by-pathHash': string;
    };
  };
  states: {
    key: string;
    value: BookStateRecord;
  };
  syncQueue: {
    key: number;
    value: SyncQueueItem;
  };
  rawFilesFallback: {
    key: string;
    value: RawFileFallbackRecord;
  };
  customAssets: {
    key: string;
    value: CustomAssetRecord;
    indexes: {
      'by-kind': 'font' | 'background';
    };
  };
  syncCache: {
    key: string;
    value: SyncCacheRecord;
  };
  dirCache: {
    key: string;
    value: CachedDirectoryRecord;
    indexes: {
      'by-accountId': string;
    };
  };
  coverThumbnails: {
    key: string;
    value: CoverThumbnailRecord;
  };
  partialDownloads: {
    key: string;
    value: PartialDownloadRecord;
    indexes: {
      'by-accountId': string;
      'by-updatedAt': number;
    };
  };
}

const DB_NAME = 'folio-reader-db';
const DB_VERSION = 7;

let dbPromise: Promise<IDBPDatabase<FolioDBSchema>> | null = null;
let dbInstance: IDBPDatabase<FolioDBSchema> | null = null;

export function getFolioDB(): Promise<IDBPDatabase<FolioDBSchema>> {
  if (!dbPromise) {
    dbPromise = openDB<FolioDBSchema>(DB_NAME, DB_VERSION, {
      upgrade(db, oldVersion, _newVersion, tx) {
        if (!db.objectStoreNames.contains('books')) {
          const books = db.createObjectStore('books', { keyPath: 'pathHash' });
          books.createIndex('by-lastOpenedAt', 'lastOpenedAt');
          books.createIndex('by-isPinned', 'isPinned');
        }
        if (oldVersion < 7) {
          tx.objectStore('books').createIndex('by-opfsKey', 'opfsKey');
        }
        if (!db.objectStoreNames.contains('chapters')) {
          const chapters = db.createObjectStore('chapters', {
            keyPath: ['pathHash', 'chapterIndex'],
          });
          chapters.createIndex('by-pathHash', 'pathHash');
        }
        if (!db.objectStoreNames.contains('footnotes')) {
          const footnotes = db.createObjectStore('footnotes', {
            keyPath: ['pathHash', 'noteId'],
          });
          footnotes.createIndex('by-pathHash', 'pathHash');
        }
        if (!db.objectStoreNames.contains('assets')) {
          const assets = db.createObjectStore('assets', {
            keyPath: ['pathHash', 'assetId'],
          });
          assets.createIndex('by-pathHash', 'pathHash');
        }
        if (!db.objectStoreNames.contains('states')) {
          db.createObjectStore('states', { keyPath: 'pathHash' });
        }
        if (!db.objectStoreNames.contains('syncQueue')) {
          db.createObjectStore('syncQueue', { keyPath: 'id', autoIncrement: true });
        }
        if (!db.objectStoreNames.contains('rawFilesFallback')) {
          db.createObjectStore('rawFilesFallback', { keyPath: 'key' });
        }
        if (!db.objectStoreNames.contains('customAssets')) {
          const custom = db.createObjectStore('customAssets', { keyPath: 'id' });
          custom.createIndex('by-kind', 'kind');
        }
        if (!db.objectStoreNames.contains('syncCache')) {
          db.createObjectStore('syncCache', { keyPath: 'key' });
        }
        if (!db.objectStoreNames.contains('dirCache')) {
          const dirCache = db.createObjectStore('dirCache', { keyPath: 'cacheKey' });
          dirCache.createIndex('by-accountId', 'accountId');
        }
        if (!db.objectStoreNames.contains('coverThumbnails')) {
          db.createObjectStore('coverThumbnails', { keyPath: 'bookId' });
        }
        if (!db.objectStoreNames.contains('partialDownloads')) {
          const pd = db.createObjectStore('partialDownloads', { keyPath: 'key' });
          pd.createIndex('by-accountId', 'accountId');
          pd.createIndex('by-updatedAt', 'updatedAt');
        }
      },
    }).then((db) => {
      dbInstance = db;
      return db;
    });
  }
  return dbPromise;
}

export function resetFolioDBForTests(): void {
  dbInstance?.close();
  dbInstance = null;
  dbPromise = null;
  persistedProgressIndexRev += 1;
}

export async function clearFolioDBDataForTests(): Promise<void> {
  const db = await getFolioDB();
  persistedProgressIndexRev += 1;
  await Promise.all([
    db.clear('books'),
    db.clear('chapters'),
    db.clear('footnotes'),
    db.clear('assets'),
    db.clear('states'),
    db.clear('syncQueue'),
    db.clear('rawFilesFallback'),
    db.clear('customAssets'),
    db.clear('syncCache'),
    db.clear('dirCache'),
    db.clear('coverThumbnails'),
    db.clear('partialDownloads'),
  ]);
}

export async function putBookMetadata(book: BookMetadata): Promise<void> {
  const db = await getFolioDB();
  await db.put('books', book);
}

export async function getBookMetadata(pathHash: string): Promise<BookMetadata | undefined> {
  const db = await getFolioDB();
  return db.get('books', pathHash);
}

export async function updateCachedBookFields(
  pathHash: string,
  fields: Partial<Pick<BookMetadata, 'isPinned' | 'lastOpenedAt' | 'cachedWithoutReading'>>
): Promise<BookMetadata | undefined> {
  const db = await getFolioDB();
  const tx = db.transaction('books', 'readwrite');
  const book = await tx.store.get(pathHash);
  if (book) {
    Object.assign(book, fields);
    await tx.store.put(book);
  }
  await tx.done;
  return book;
}

export async function listBooks(): Promise<BookMetadata[]> {
  const db = await getFolioDB();
  const books = await db.getAll('books');
  return books
    .filter((book) => !book.relativePath.startsWith('staged-book/'))
    .sort((a, b) => b.lastOpenedAt - a.lastOpenedAt);
}

/** Publish a parsed edition and its derived records together. */
export async function commitBookReplacement(
  original: BookMetadata,
  parsed: BookMetadata,
  update: (parsed: BookMetadata, current: BookMetadata) => BookMetadata,
  signal?: AbortSignal,
  createIfMissing = false
) {
  const db = await getFolioDB();
  const tx = db.transaction(['books', 'chapters', 'footnotes', 'assets'], 'readwrite');
  const books = tx.objectStore('books');
  const saved = await books.get(original.pathHash);
  if (
    signal?.aborted ||
    (createIfMissing
      ? saved !== undefined
      : !saved ||
        saved.opfsKey !== original.opfsKey ||
        (original.contentHash && saved.contentHash !== original.contentHash))
  ) {
    await tx.done;
    throw new DOMException('Cached book changed', 'AbortError');
  }
  const current = saved ?? original;
  const range = IDBKeyRange.bound([original.pathHash], [original.pathHash, []], false, true);
  async function moveRecords(storeName: 'chapters' | 'footnotes' | 'assets') {
    const store = tx.objectStore(storeName);
    await store.delete(range);
    let cursor = await store.index('by-pathHash').openCursor(parsed.pathHash);
    while (cursor) {
      await store.put({ ...cursor.value, pathHash: original.pathHash });
      await cursor.delete();
      cursor = await cursor.continue();
    }
  }
  try {
    const metadata = {
      ...update(parsed, current),
      pathHash: original.pathHash,
      relativePath: original.relativePath,
      opfsKey: parsed.opfsKey,
      lastOpenedAt: current.lastOpenedAt,
      cachedWithoutReading: current.cachedWithoutReading,
      addedAt: current.addedAt,
      isPinned: current.isPinned,
    };
    await Promise.all([moveRecords('chapters'), moveRecords('footnotes'), moveRecords('assets')]);
    signal?.throwIfAborted();
    await books.delete(parsed.pathHash);
    await books.put(metadata);
    const releasedKey =
      original.opfsKey && !(await books.index('by-opfsKey').count(original.opfsKey))
        ? original.opfsKey
        : undefined;
    await tx.done;
    return { metadata, releasedKey };
  } catch (error) {
    try {
      tx.abort();
    } catch {
      /* The underlying request may have already aborted it. */
    }
    await tx.done.catch(() => {});
    throw error;
  }
}

export async function putChaptersBatch(chapters: ChapterRecord[]): Promise<void> {
  if (chapters.length === 0) return;
  const db = await getFolioDB();
  const tx = db.transaction('chapters', 'readwrite');
  for (const ch of chapters) {
    void tx.store.put(ch);
  }
  await tx.done;
}

export async function getChapter(
  pathHash: string,
  chapterIndex: number
): Promise<ChapterRecord | undefined> {
  const db = await getFolioDB();
  return db.get('chapters', [pathHash, chapterIndex]);
}

export async function getBookChapters(pathHash: string): Promise<ChapterRecord[]> {
  const db = await getFolioDB();
  const list = await db.getAllFromIndex('chapters', 'by-pathHash', pathHash);
  return list.sort((a, b) => a.chapterIndex - b.chapterIndex);
}

export async function deleteChaptersFrom(
  pathHash: string,
  fromChapterIndex: number
): Promise<void> {
  const db = await getFolioDB();
  const tx = db.transaction('chapters', 'readwrite');
  const index = tx.store.index('by-pathHash');
  let cursor = await index.openCursor(pathHash);
  while (cursor) {
    if (cursor.value.chapterIndex >= fromChapterIndex) {
      await cursor.delete();
    }
    cursor = await cursor.continue();
  }
  await tx.done;
}

export async function putFootnotesBatch(footnotes: FootnoteRecord[]): Promise<void> {
  if (footnotes.length === 0) return;
  const db = await getFolioDB();
  const tx = db.transaction('footnotes', 'readwrite');
  for (const fn of footnotes) {
    void tx.store.put(fn);
  }
  await tx.done;
}

export async function getFootnote(
  pathHash: string,
  noteId: string
): Promise<FootnoteRecord | undefined> {
  const db = await getFolioDB();
  return db.get('footnotes', [pathHash, noteId]);
}

export async function getBookFootnotes(pathHash: string): Promise<FootnoteRecord[]> {
  const db = await getFolioDB();
  return db.getAllFromIndex('footnotes', 'by-pathHash', pathHash);
}

let cachedBlobStructuredCloneSupport: boolean | null = null;

function supportsBlobStructuredClone(): boolean {
  if (cachedBlobStructuredCloneSupport !== null) {
    return cachedBlobStructuredCloneSupport;
  }
  try {
    const cloned = structuredClone(new Blob([new Uint8Array([1])]));
    cachedBlobStructuredCloneSupport = typeof cloned?.size === 'number' && cloned.size === 1;
  } catch {
    cachedBlobStructuredCloneSupport = false;
  }
  return cachedBlobStructuredCloneSupport;
}

export async function putAssetsBatch(assets: AssetRecord[]): Promise<void> {
  if (assets.length === 0) return;
  const needsArrayBuffer = !supportsBlobStructuredClone();
  const prepared: AssetRecord[] = needsArrayBuffer
    ? await Promise.all(
        assets.map(async (asset) => ({
          ...asset,
          data: asset.data ?? (await asset.blob.arrayBuffer()),
        }))
      )
    : assets;
  const db = await getFolioDB();
  const tx = db.transaction('assets', 'readwrite');
  for (const asset of prepared) {
    void tx.store.put(asset);
  }
  await tx.done;
}

export async function getAsset(
  pathHash: string,
  assetId: string
): Promise<AssetRecord | undefined> {
  const db = await getFolioDB();
  const record = await db.get('assets', [pathHash, assetId]);
  if (!record) return undefined;
  if (
    record.data &&
    (typeof record.blob?.size !== 'number' || typeof record.blob?.slice !== 'function')
  ) {
    return {
      ...record,
      blob: new Blob([record.data], { type: record.mimeType }),
    };
  }
  return record;
}

/** Release the book and its parsed rows together, electing at most one last owner to unlink the file. */
export async function deleteBookContentData(pathHash: string) {
  const db = await getFolioDB();
  const tx = db.transaction(['books', 'chapters', 'footnotes', 'assets'], 'readwrite');
  const books = tx.objectStore('books');
  const meta = await books.get(pathHash);
  // All three primary keys start with pathHash; their second part is a number or string,
  // both of which sort below an array in IndexedDB. Range deletes never load blob values.
  const range = IDBKeyRange.bound([pathHash], [pathHash, []], false, true);
  await Promise.all([
    books.delete(pathHash),
    tx.objectStore('chapters').delete(range),
    tx.objectStore('footnotes').delete(range),
    tx.objectStore('assets').delete(range),
  ]);
  const key = meta?.opfsKey;
  const releasedKey = key && !(await books.index('by-opfsKey').count(key)) ? key : undefined;
  await tx.done;
  return { meta, releasedKey };
}

export async function putBookState(state: BookStateRecord): Promise<void> {
  const db = await getFolioDB();
  await db.put('states', state);
}

export async function getBookState(pathHash: string): Promise<BookStateRecord | undefined> {
  const db = await getFolioDB();
  return db.get('states', pathHash);
}

export async function listBookStates(): Promise<BookStateRecord[]> {
  const db = await getFolioDB();
  return db.getAll('states');
}

export async function deleteBookState(pathHash: string): Promise<void> {
  const db = await getFolioDB();
  await db.delete('states', pathHash);
}

export async function enqueueSyncItem(item: Omit<SyncQueueItem, 'id'>): Promise<number> {
  const db = await getFolioDB();
  const tx = db.transaction('syncQueue', 'readwrite');
  const existing = await tx.store.getAll();
  for (const row of existing) {
    if (row.id !== undefined && row.type === item.type && row.pathHash === item.pathHash) {
      await tx.store.delete(row.id);
    }
  }
  const id = await tx.store.add(item as SyncQueueItem);
  await tx.done;
  return id;
}

export async function listSyncQueue(): Promise<SyncQueueItem[]> {
  const db = await getFolioDB();
  const items = await db.getAll('syncQueue');
  return items.sort((a, b) => (a.id ?? 0) - (b.id ?? 0));
}

export async function deleteSyncQueueItems(ids: readonly number[]): Promise<void> {
  if (ids.length === 0) return;
  const db = await getFolioDB();
  const tx = db.transaction('syncQueue', 'readwrite');
  for (const id of ids) {
    void tx.store.delete(id);
  }
  await tx.done;
}

export async function clearSyncQueue(): Promise<void> {
  const db = await getFolioDB();
  await db.clear('syncQueue');
}

export async function estimateParsedBooksContentBytes(): Promise<Map<string, number>> {
  const db = await getFolioDB();
  const perBook = new Map<string, number>();
  const addBytes = (pathHash: string, bytes: number) => {
    if (!pathHash || bytes <= 0) return;
    perBook.set(pathHash, (perBook.get(pathHash) ?? 0) + bytes);
  };

  const tx = db.transaction(['chapters', 'footnotes', 'assets'], 'readonly');

  let chCursor = await tx.objectStore('chapters').openCursor();
  while (chCursor) {
    const rec = chCursor.value;
    addBytes(rec.pathHash, ((rec.html?.length ?? 0) + (rec.title?.length ?? 0)) * 2);
    chCursor = await chCursor.continue();
  }

  let fnCursor = await tx.objectStore('footnotes').openCursor();
  while (fnCursor) {
    const rec = fnCursor.value;
    addBytes(rec.pathHash, ((rec.html?.length ?? 0) + (rec.title?.length ?? 0)) * 2);
    fnCursor = await fnCursor.continue();
  }

  let assetCursor = await tx.objectStore('assets').openCursor();
  while (assetCursor) {
    const rec = assetCursor.value;
    const size = rec.data?.byteLength ?? rec.blob?.size ?? 0;
    addBytes(rec.pathHash, size);
    assetCursor = await assetCursor.continue();
  }

  await tx.done;
  return perBook;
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

  let readingStatesBytes = 0;
  for (const st of states) {
    readingStatesBytes += JSON.stringify(st).length * 2;
  }
  for (const q of queue) {
    readingStatesBytes += JSON.stringify(q).length * 2;
  }

  const tombstones: Record<string, number> = {};
  if (tombstonesRow?.value && typeof tombstonesRow.value === 'object') {
    for (const [bookId, ts] of Object.entries(tombstonesRow.value as Record<string, unknown>)) {
      if (typeof ts === 'number' && Number.isFinite(ts) && ts > 0) {
        tombstones[bookId] = ts;
      }
    }
    readingStatesBytes += new TextEncoder().encode(JSON.stringify(tombstones)).byteLength;
  }

  const progressEntries = Array.isArray(progressRow?.value)
    ? (progressRow.value as ProgressIndexEntry[])
    : [];
  const countedBookIds = new Set<string>();
  for (const entry of progressEntries) {
    if (!entry || typeof entry.bookId !== 'string') continue;
    const delTs = tombstones[entry.bookId];
    if (typeof delTs === 'number' && entry.t <= delTs) continue;
    countedBookIds.add(entry.bookId);
  }
  if (progressEntries.length > 0) {
    readingStatesBytes += new TextEncoder().encode(JSON.stringify(progressEntries)).byteLength;
  }

  const syncIdByPathHash = new Map<string, string>();
  for (const book of books) {
    if (book.syncBookId) {
      syncIdByPathHash.set(book.pathHash, book.syncBookId);
    }
  }
  let extraLocalStatesCount = 0;
  for (const st of states) {
    const syncId = syncIdByPathHash.get(st.pathHash);
    if (!syncId || !countedBookIds.has(syncId)) {
      extraLocalStatesCount += 1;
    }
  }

  try {
    if (typeof window !== 'undefined' && typeof window.localStorage?.getItem === 'function') {
      for (const k of [
        'folio-reader-settings-v1',
        'folio-reader-device-settings-v1',
        'folio-reader-lang-v1',
      ]) {
        const val = window.localStorage.getItem(k);
        if (val) {
          readingStatesBytes += val.length * 2;
        }
      }
    }
  } catch {
    // Ignore localStorage access errors.
  }

  let customAssetsBytes = 0;
  for (const ca of customAssets) {
    customAssetsBytes += ca.data?.byteLength ?? ca.blob?.size ?? 0;
  }

  let coverThumbnailsBytes = 0;
  for (const ct of coverThumbnails) {
    coverThumbnailsBytes += ct.blob?.size ?? ct.data?.byteLength ?? 0;
  }

  return {
    readingStatesCount: countedBookIds.size + extraLocalStatesCount,
    readingStatesBytes,
    customAssetsCount: customAssets.length,
    customAssetsBytes,
    coverThumbnailsCount: coverThumbnails.length,
    coverThumbnailsBytes,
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
  persistedProgressIndexRev += 1;
  notifyCoverThumbnailsUpdated();
}

const coverThumbnailListeners = new Set<() => void>();

export function subscribeCoverThumbnailsUpdated(listener: () => void): () => void {
  coverThumbnailListeners.add(listener);
  return () => {
    coverThumbnailListeners.delete(listener);
  };
}

export function notifyCoverThumbnailsUpdated(): void {
  for (const listener of coverThumbnailListeners) {
    listener();
  }
}

export async function putCoverThumbnail(record: CoverThumbnailRecord): Promise<void> {
  const id = record.bookId.trim();
  if (!id) return;
  const needsArrayBuffer = !supportsBlobStructuredClone();
  const payload: CoverThumbnailRecord = needsArrayBuffer
    ? {
        ...record,
        bookId: id,
        data:
          record.data ??
          (record.blob && typeof record.blob.arrayBuffer === 'function'
            ? await record.blob.arrayBuffer()
            : undefined),
      }
    : { ...record, bookId: id };
  const db = await getFolioDB();
  await db.put('coverThumbnails', payload);
  notifyCoverThumbnailsUpdated();
}

function hydrateCoverThumbnailRecord(
  rec: CoverThumbnailRecord | undefined
): CoverThumbnailRecord | undefined {
  if (!rec) return undefined;
  if (rec.data && (typeof rec.blob?.size !== 'number' || typeof rec.blob?.slice !== 'function')) {
    return { ...rec, blob: new Blob([rec.data], { type: rec.mimeType }) };
  }
  return rec;
}

export async function getCoverThumbnail(bookId: string): Promise<CoverThumbnailRecord | undefined> {
  const id = bookId.trim();
  if (!id) return undefined;
  const db = await getFolioDB();
  return hydrateCoverThumbnailRecord(await db.get('coverThumbnails', id));
}

export async function getAllCoverThumbnails(): Promise<CoverThumbnailRecord[]> {
  const db = await getFolioDB();
  const rows = await db.getAll('coverThumbnails');
  const hydrated: CoverThumbnailRecord[] = [];
  for (const row of rows) {
    const rec = hydrateCoverThumbnailRecord(row);
    if (rec) hydrated.push(rec);
  }
  return hydrated;
}

export async function deleteCoverThumbnail(bookId: string): Promise<void> {
  const id = bookId.trim();
  if (!id) return;
  const db = await getFolioDB();
  const existingKey = await db.getKey('coverThumbnails', id);
  if (existingKey === undefined) return;
  await db.delete('coverThumbnails', id);
  notifyCoverThumbnailsUpdated();
}

export async function deleteCoverThumbnailsBySourcePathKey(
  sourcePathKey: string,
  exceptBookId?: string
): Promise<number> {
  const cleanKey = sourcePathKey.trim().toLowerCase();
  if (!cleanKey) return 0;
  const db = await getFolioDB();
  const tx = db.transaction('coverThumbnails', 'readwrite');
  const exclude = exceptBookId?.trim();
  let deleted = 0;
  let cursor = await tx.store.openCursor();
  while (cursor) {
    if (cursor.value.sourcePathKey?.toLowerCase() === cleanKey && cursor.primaryKey !== exclude) {
      await cursor.delete();
      deleted += 1;
    }
    cursor = await cursor.continue();
  }
  await tx.done;
  if (deleted > 0) {
    notifyCoverThumbnailsUpdated();
  }
  return deleted;
}

function hydrateCustomAssetRecord(
  rec: CustomAssetRecord | undefined
): CustomAssetRecord | undefined {
  if (!rec) return undefined;
  if (rec.data && (typeof rec.blob?.size !== 'number' || typeof rec.blob?.slice !== 'function')) {
    return { ...rec, blob: new Blob([rec.data], { type: rec.mimeType }) };
  }
  return rec;
}

export async function putCustomAsset(asset: CustomAssetRecord): Promise<void> {
  const needsArrayBuffer = asset.kind === 'font' || !supportsBlobStructuredClone();
  const data =
    asset.data ??
    (needsArrayBuffer && !asset.deleted && typeof asset.blob?.arrayBuffer === 'function'
      ? await asset.blob.arrayBuffer()
      : undefined);
  const size = asset.size ?? data?.byteLength ?? asset.blob?.size ?? 0;
  const record: CustomAssetRecord = {
    ...asset,
    size,
    updatedAt: asset.updatedAt ?? asset.addedAt ?? Date.now(),
    data,
  };
  const db = await getFolioDB();
  await db.put('customAssets', record);
}

export async function getCustomAssetRaw(id: string): Promise<CustomAssetRecord | undefined> {
  const db = await getFolioDB();
  return hydrateCustomAssetRecord(await db.get('customAssets', id));
}

export async function getCustomAsset(id: string): Promise<CustomAssetRecord | undefined> {
  const rec = await getCustomAssetRaw(id);
  if (!rec || rec.deleted) return undefined;
  return rec;
}

export async function listCustomAssets(kind?: 'font' | 'background'): Promise<CustomAssetRecord[]> {
  const db = await getFolioDB();
  const rows = kind
    ? await db.getAllFromIndex('customAssets', 'by-kind', kind)
    : await db.getAll('customAssets');
  return rows
    .filter((row) => !row.deleted)
    .map((row) => hydrateCustomAssetRecord(row)!)
    .sort((a, b) => b.addedAt - a.addedAt);
}

export async function listAllCustomAssetRecords(): Promise<CustomAssetRecord[]> {
  const db = await getFolioDB();
  const rows = await db.getAll('customAssets');
  return rows.map((row) => hydrateCustomAssetRecord(row)!);
}

export async function deleteCustomAsset(id: string, options?: { purge?: boolean }): Promise<void> {
  const db = await getFolioDB();
  if (options?.purge) {
    await db.delete('customAssets', id);
    return;
  }
  const existing = await db.get('customAssets', id);
  if (!existing) return;
  const now = Date.now();
  const tombstone: CustomAssetRecord = {
    ...existing,
    deleted: true,
    size: 0,
    updatedAt: Math.max(now, (existing.updatedAt ?? existing.addedAt ?? 0) + 1),
    blob: new Blob([], { type: existing.mimeType }),
    data: new ArrayBuffer(0),
  };
  await db.put('customAssets', tombstone);
}

/**
 * IndexedDB-backed fallback file store used when OPFS is unavailable (e.g. restricted private mode or unit tests).
 */
export class IndexedDBFallbackFileStore implements LocalFileStore {
  async writeFromStream(
    key: string,
    stream: ReadableStream<Uint8Array>,
    onProgress?: (bytesWritten: number) => void
  ): Promise<number> {
    const reader = stream.getReader();
    const parts: ArrayBuffer[] = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          const copy = new Uint8Array(value.byteLength);
          copy.set(value);
          parts.push(copy.buffer);
          total += value.byteLength;
          onProgress?.(total);
        }
      }
    } finally {
      reader.releaseLock();
    }
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const part of parts) {
      const view = new Uint8Array(part);
      merged.set(view, offset);
      offset += view.byteLength;
    }
    const db = await getFolioDB();
    await db.put('rawFilesFallback', {
      key,
      data: merged.buffer,
      updatedAt: Date.now(),
    });
    return total;
  }

  async writeBytes(key: string, data: Uint8Array): Promise<void> {
    const copy = new Uint8Array(data.byteLength);
    copy.set(data);
    const db = await getFolioDB();
    await db.put('rawFilesFallback', {
      key,
      data: copy.buffer,
      updatedAt: Date.now(),
    });
  }

  async writeChunkAtOffset(
    key: string,
    offset: number,
    data: Uint8Array | ReadableStream<Uint8Array>,
    options?: { truncate?: boolean; onChunkBytes?: (deltaBytes: number) => void }
  ): Promise<number> {
    let incoming: Uint8Array;
    if (data instanceof Uint8Array) {
      incoming = data;
      options?.onChunkBytes?.(data.byteLength);
    } else {
      const reader = data.getReader();
      const parts: Uint8Array[] = [];
      let total = 0;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value && value.byteLength > 0) {
            parts.push(new Uint8Array(value));
            total += value.byteLength;
            options?.onChunkBytes?.(value.byteLength);
          }
        }
      } finally {
        reader.releaseLock();
      }
      incoming = new Uint8Array(total);
      let pos = 0;
      for (const p of parts) {
        incoming.set(p, pos);
        pos += p.byteLength;
      }
    }

    const db = await getFolioDB();
    const safeOffset = options?.truncate ? 0 : Math.max(0, offset);
    const existingRow = safeOffset > 0 ? await db.get('rawFilesFallback', key) : undefined;
    const prevBytes = existingRow ? new Uint8Array(existingRow.data) : new Uint8Array(0);
    const nextLen = Math.max(
      safeOffset > 0 ? prevBytes.byteLength : 0,
      safeOffset + incoming.byteLength
    );
    const nextBuf = new Uint8Array(nextLen);
    if (safeOffset > 0 && prevBytes.byteLength > 0) {
      nextBuf.set(prevBytes.subarray(0, Math.min(prevBytes.byteLength, safeOffset)), 0);
      if (prevBytes.byteLength > safeOffset + incoming.byteLength) {
        nextBuf.set(
          prevBytes.subarray(safeOffset + incoming.byteLength),
          safeOffset + incoming.byteLength
        );
      }
    }
    nextBuf.set(incoming, safeOffset);
    await db.put('rawFilesFallback', {
      key,
      data: nextBuf.buffer,
      updatedAt: Date.now(),
    });
    return incoming.byteLength;
  }

  async getFile(key: string): Promise<Blob | null> {
    const db = await getFolioDB();
    const row = await db.get('rawFilesFallback', key);
    return row ? new Blob([row.data]) : null;
  }

  async exists(key: string): Promise<boolean> {
    const db = await getFolioDB();
    const count = await db.count('rawFilesFallback', key);
    return count > 0;
  }

  async getSize(key: string): Promise<number> {
    const db = await getFolioDB();
    const row = await db.get('rawFilesFallback', key);
    return row?.data.byteLength ?? 0;
  }

  async deleteFile(key: string): Promise<void> {
    const db = await getFolioDB();
    await db.delete('rawFilesFallback', key);
  }

  async listKeys(): Promise<string[]> {
    const db = await getFolioDB();
    return db.getAllKeys('rawFilesFallback');
  }
}

const SYNC_CACHE_INDEX_IDB_KEY = 'progressIndex';
const SYNC_CACHE_TOMBSTONES_IDB_KEY = 'tombstones';
const SYNC_CACHE_BASELINE_PREFIX = 'baseline:';
const LAST_SYNC_AT_STORAGE_KEY = 'folio-reader-last-sync-at-v1';
const LAST_SYNC_MAP_STORAGE_KEY = 'folio-reader-last-sync-map-v1';
let persistedProgressIndexRev = 0;

function readPersistedLastSyncMap(): Record<string, number> {
  try {
    if (typeof window !== 'undefined' && typeof window.localStorage?.getItem === 'function') {
      const raw = window.localStorage.getItem(LAST_SYNC_MAP_STORAGE_KEY);
      if (!raw) return {};
      const parsed = JSON.parse(raw) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
      const out: Record<string, number> = {};
      for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
        if (typeof v === 'number' && Number.isFinite(v) && v > 0) {
          out[k] = v;
        }
      }
      return out;
    }
  } catch {
    // Ignore storage read errors.
  }
  return {};
}

export function readPersistedLastSyncAt(backendId: string | null): number | null {
  if (!backendId) return null;
  const map = readPersistedLastSyncMap();
  return map[backendId] ?? null;
}

export function writePersistedLastSyncAt(backendId: string | null, ts: number | null): void {
  try {
    if (typeof window !== 'undefined' && typeof window.localStorage?.setItem === 'function') {
      if (!backendId) {
        if (ts === null) {
          window.localStorage.removeItem(LAST_SYNC_MAP_STORAGE_KEY);
          window.localStorage.removeItem(LAST_SYNC_AT_STORAGE_KEY);
        }
        return;
      }
      const map = readPersistedLastSyncMap();
      if (ts && ts > 0) {
        map[backendId] = ts;
      } else {
        delete map[backendId];
      }
      if (Object.keys(map).length === 0) {
        window.localStorage.removeItem(LAST_SYNC_MAP_STORAGE_KEY);
      } else {
        window.localStorage.setItem(LAST_SYNC_MAP_STORAGE_KEY, JSON.stringify(map));
      }
    }
  } catch {
    // Ignore storage write errors.
  }
}

export function deletePersistedLastSyncAt(backendId: string): void {
  if (!backendId.trim()) return;
  writePersistedLastSyncAt(backendId, null);
}

export interface SyncBackendBaseline {
  backendId: string;
  entries: ProgressIndexEntry[];
  tombstones: Record<string, number>;
  lastSyncAt: number;
  settingsUpdatedAt?: number;
  remoteEtag?: string;
}

export function getPersistedProgressIndexRevision(): number {
  return persistedProgressIndexRev;
}

export async function getSyncBackendBaseline(
  backendId: string
): Promise<SyncBackendBaseline | null> {
  if (!backendId.trim()) return null;
  const db = await getFolioDB();
  const row = await db.get('syncCache', `${SYNC_CACHE_BASELINE_PREFIX}${backendId}`);
  const raw = row?.value;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return null;
  }
  const obj = raw as Partial<SyncBackendBaseline>;
  const tombstones: Record<string, number> = {};
  if (obj.tombstones && typeof obj.tombstones === 'object' && !Array.isArray(obj.tombstones)) {
    for (const [bookId, ts] of Object.entries(obj.tombstones as Record<string, unknown>)) {
      if (typeof ts === 'number' && Number.isFinite(ts) && ts > 0) {
        tombstones[bookId] = ts;
      }
    }
  }
  return {
    backendId: typeof obj.backendId === 'string' && obj.backendId ? obj.backendId : backendId,
    entries: Array.isArray(obj.entries) ? (obj.entries as ProgressIndexEntry[]) : [],
    tombstones,
    lastSyncAt:
      typeof obj.lastSyncAt === 'number' && Number.isFinite(obj.lastSyncAt) && obj.lastSyncAt > 0
        ? obj.lastSyncAt
        : 0,
    settingsUpdatedAt:
      typeof obj.settingsUpdatedAt === 'number' && Number.isFinite(obj.settingsUpdatedAt)
        ? obj.settingsUpdatedAt
        : undefined,
    remoteEtag: typeof obj.remoteEtag === 'string' ? obj.remoteEtag : undefined,
  };
}

export async function putSyncBackendBaseline(baseline: SyncBackendBaseline): Promise<void> {
  if (!baseline.backendId.trim()) return;
  const db = await getFolioDB();
  await db.put('syncCache', {
    key: `${SYNC_CACHE_BASELINE_PREFIX}${baseline.backendId}`,
    value: baseline,
    updatedAt: Date.now(),
  });
}

export async function deleteSyncBackendBaseline(backendId: string): Promise<void> {
  if (!backendId.trim()) return;
  const db = await getFolioDB();
  await db.delete('syncCache', `${SYNC_CACHE_BASELINE_PREFIX}${backendId}`);
}

export async function getPersistedTombstones(): Promise<Record<string, number>> {
  const db = await getFolioDB();
  const row = await db.get('syncCache', SYNC_CACHE_TOMBSTONES_IDB_KEY);
  const raw = row?.value;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {};
  }
  const out: Record<string, number> = {};
  for (const [bookId, ts] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof ts === 'number' && Number.isFinite(ts) && ts > 0) {
      out[bookId] = ts;
    }
  }
  return out;
}

export async function putPersistedTombstones(tombstones: Record<string, number>): Promise<void> {
  const db = await getFolioDB();
  await db.put('syncCache', {
    key: SYNC_CACHE_TOMBSTONES_IDB_KEY,
    value: tombstones,
    updatedAt: Date.now(),
  });
}

export async function getPersistedProgressIndex(): Promise<ProgressIndexEntry[]> {
  const db = await getFolioDB();
  const row = await db.get('syncCache', SYNC_CACHE_INDEX_IDB_KEY);
  return Array.isArray(row?.value) ? (row.value as ProgressIndexEntry[]) : [];
}

export async function putPersistedProgressIndex(entries: ProgressIndexEntry[]): Promise<void> {
  const db = await getFolioDB();
  await db.put('syncCache', {
    key: SYNC_CACHE_INDEX_IDB_KEY,
    value: entries,
    updatedAt: Date.now(),
  });
  persistedProgressIndexRev += 1;
}

export async function clearPersistedSyncCache(): Promise<void> {
  const db = await getFolioDB();
  await db.clear('syncCache');
  persistedProgressIndexRev += 1;
}

export function normalizeCachedDirectoryPath(rawPath: string): string {
  return normalizeRelativePosixPath(rawPath);
}

export function makeDirectoryCacheKey(accountId: string, rawPath: string): string {
  return `${accountId}::${normalizeCachedDirectoryPath(rawPath)}`;
}

export async function getCachedDirectoryListing(
  accountId: string,
  path: string
): Promise<CachedDirectoryRecord | null> {
  if (!accountId.trim()) return null;
  const db = await getFolioDB();
  const row = await db.get('dirCache', makeDirectoryCacheKey(accountId, path));
  return row ?? null;
}

export async function putCachedDirectoryListing(
  accountId: string,
  path: string,
  entries: CloudFileEntry[],
  meta?: { eTag?: string; mtime?: number }
): Promise<void> {
  if (!accountId.trim()) return;
  const normalizedPath = normalizeCachedDirectoryPath(path);
  const db = await getFolioDB();
  const record: CachedDirectoryRecord = {
    cacheKey: makeDirectoryCacheKey(accountId, normalizedPath),
    accountId,
    normalizedPath,
    entries,
    updatedAt: Date.now(),
  };
  if (meta?.eTag !== undefined) {
    record.folderEtag = meta.eTag;
  }
  if (meta?.mtime !== undefined) {
    record.folderMtime = meta.mtime;
  }
  await db.put('dirCache', record);
}

export async function listCachedDirectoriesForAccount(
  accountId: string
): Promise<CachedDirectoryRecord[]> {
  if (!accountId.trim()) return [];
  const db = await getFolioDB();
  return db.getAllFromIndex('dirCache', 'by-accountId', accountId);
}

export async function evictDirectoryCachePrefix(
  accountId: string,
  prefixPath: string
): Promise<void> {
  if (!accountId.trim()) return;
  const prefix = normalizeCachedDirectoryPath(prefixPath);
  if (!prefix) {
    await purgeAccountDirectoryCache(accountId);
    return;
  }
  const prefixLower = prefix.toLowerCase();
  const childPrefixLower = `${prefixLower}/`;
  const db = await getFolioDB();
  const tx = db.transaction('dirCache', 'readwrite');
  const index = tx.store.index('by-accountId');
  let cursor = await index.openCursor(accountId);
  while (cursor) {
    const pLower = cursor.value.normalizedPath.toLowerCase();
    if (pLower === prefixLower || pLower.startsWith(childPrefixLower)) {
      await cursor.delete();
    }
    cursor = await cursor.continue();
  }
  await tx.done;
}

export async function purgeAccountDirectoryCache(accountId: string): Promise<void> {
  if (!accountId.trim()) return;
  const db = await getFolioDB();
  const tx = db.transaction('dirCache', 'readwrite');
  const index = tx.store.index('by-accountId');
  let cursor = await index.openKeyCursor(accountId);
  while (cursor) {
    await tx.store.delete(cursor.primaryKey);
    cursor = await cursor.continue();
  }
  await tx.done;
}

export function makePartialDownloadKey(accountId: string, remotePath: string): string {
  return `${accountId}::${normalizeRelativePosixPath(remotePath)}`;
}

export function makePartialDownloadOpfsKey(accountId: string, remotePath: string): string {
  const raw = `${accountId}__${normalizeRelativePosixPath(remotePath)}`;
  const safe = raw.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 100) || 'partial';
  return `downloads/${safe}.part`;
}

export async function getPartialDownload(
  accountId: string,
  remotePath: string
): Promise<PartialDownloadRecord | undefined> {
  if (!accountId.trim()) return undefined;
  const db = await getFolioDB();
  return db.get('partialDownloads', makePartialDownloadKey(accountId, remotePath));
}

export async function putPartialDownload(record: PartialDownloadRecord): Promise<void> {
  const db = await getFolioDB();
  await db.put('partialDownloads', record);
}

export async function deletePartialDownload(key: string): Promise<void> {
  if (!key.trim()) return;
  const db = await getFolioDB();
  await db.delete('partialDownloads', key);
}

export async function listPartialDownloadsForAccount(
  accountId: string
): Promise<PartialDownloadRecord[]> {
  if (!accountId.trim()) return [];
  const db = await getFolioDB();
  return db.getAllFromIndex('partialDownloads', 'by-accountId', accountId);
}

export async function listAllPartialDownloads(): Promise<PartialDownloadRecord[]> {
  const db = await getFolioDB();
  return db.getAll('partialDownloads');
}

export async function clearAllPartialDownloads(): Promise<void> {
  const db = await getFolioDB();
  await db.clear('partialDownloads');
}
