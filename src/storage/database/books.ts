import type {
  AssetRecord,
  BookMetadata,
  BookStateRecord,
  ChapterRecord,
  FootnoteRecord,
  SyncQueueItem,
} from '@/types/book';
import { getFolioDB, type FolioDBSchema } from './schema';
import { supportsBlobStructuredClone } from './blobRecords';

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

async function putBookRecords<Store extends 'chapters' | 'footnotes'>(
  store: Store,
  records: FolioDBSchema[Store]['value'][]
): Promise<void> {
  if (records.length === 0) return;
  const db = await getFolioDB();
  const tx = db.transaction(store, 'readwrite');
  for (const record of records) {
    void tx.store.put(record);
  }
  await tx.done;
}

export function putChaptersBatch(chapters: ChapterRecord[]): Promise<void> {
  return putBookRecords('chapters', chapters);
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

export function putFootnotesBatch(footnotes: FootnoteRecord[]): Promise<void> {
  return putBookRecords('footnotes', footnotes);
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

export async function prepareAsset(asset: AssetRecord) {
  return supportsBlobStructuredClone()
    ? asset
    : { ...asset, data: asset.data ?? (await asset.blob.arrayBuffer()) };
}

export async function putAssetsBatch(assets: AssetRecord[]): Promise<void> {
  if (assets.length === 0) return;
  const prepared = await Promise.all(assets.map(prepareAsset));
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
