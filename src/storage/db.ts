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

export interface RawFileFallbackRecord {
  key: string;
  blob: Blob;
  updatedAt: number;
}

export interface FolioDBSchema extends DBSchema {
  books: {
    key: string;
    value: BookMetadata;
    indexes: {
      'by-lastOpenedAt': number;
      'by-isPinned': number;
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
}

const DB_NAME = 'folio-reader-db';
const DB_VERSION = 1;

let dbPromise: Promise<IDBPDatabase<FolioDBSchema>> | null = null;
let dbInstance: IDBPDatabase<FolioDBSchema> | null = null;

export function getFolioDB(): Promise<IDBPDatabase<FolioDBSchema>> {
  if (!dbPromise) {
    dbPromise = openDB<FolioDBSchema>(DB_NAME, DB_VERSION, {
      upgrade(db) {
        if (!db.objectStoreNames.contains('books')) {
          const books = db.createObjectStore('books', { keyPath: 'pathHash' });
          books.createIndex('by-lastOpenedAt', 'lastOpenedAt');
          books.createIndex('by-isPinned', 'isPinned');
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
}

export async function putBookMetadata(book: BookMetadata): Promise<void> {
  const db = await getFolioDB();
  await db.put('books', book);
}

export async function getBookMetadata(pathHash: string): Promise<BookMetadata | undefined> {
  const db = await getFolioDB();
  return db.get('books', pathHash);
}

export async function listBooks(): Promise<BookMetadata[]> {
  const db = await getFolioDB();
  const books = await db.getAll('books');
  return books.sort((a, b) => b.lastOpenedAt - a.lastOpenedAt);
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

export async function putAssetsBatch(assets: AssetRecord[]): Promise<void> {
  if (assets.length === 0) return;
  const db = await getFolioDB();
  const tx = db.transaction('assets', 'readwrite');
  for (const asset of assets) {
    void tx.store.put(asset);
  }
  await tx.done;
}

export async function getAsset(
  pathHash: string,
  assetId: string
): Promise<AssetRecord | undefined> {
  const db = await getFolioDB();
  return db.get('assets', [pathHash, assetId]);
}

async function deleteByPathHashIndex(
  storeName: 'chapters' | 'footnotes' | 'assets',
  pathHash: string
): Promise<void> {
  const db = await getFolioDB();
  const tx = db.transaction(storeName, 'readwrite');
  const index = tx.store.index('by-pathHash');
  let cursor = await index.openKeyCursor(pathHash);
  while (cursor) {
    await tx.store.delete(cursor.primaryKey);
    cursor = await cursor.continue();
  }
  await tx.done;
}

/**
 * Deletes cached book metadata, chapters, footnotes, and assets while preserving
 * `states` progress metadata so reading progress survives cache eviction.
 */
export async function deleteBookContentData(pathHash: string): Promise<void> {
  await Promise.all([
    deleteByPathHashIndex('chapters', pathHash),
    deleteByPathHashIndex('footnotes', pathHash),
    deleteByPathHashIndex('assets', pathHash),
  ]);
  const db = await getFolioDB();
  await db.delete('books', pathHash);
}

export async function putBookState(state: BookStateRecord): Promise<void> {
  const db = await getFolioDB();
  await db.put('states', state);
}

export async function getBookState(pathHash: string): Promise<BookStateRecord | undefined> {
  const db = await getFolioDB();
  return db.get('states', pathHash);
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
    const db = await getFolioDB();
    await db.put('rawFilesFallback', {
      key,
      blob: new Blob(parts),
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
      blob: new Blob([copy.buffer]),
      updatedAt: Date.now(),
    });
  }

  async getFile(key: string): Promise<Blob | null> {
    const db = await getFolioDB();
    const row = await db.get('rawFilesFallback', key);
    return row?.blob ?? null;
  }

  async exists(key: string): Promise<boolean> {
    const db = await getFolioDB();
    const count = await db.count('rawFilesFallback', key);
    return count > 0;
  }

  async getSize(key: string): Promise<number> {
    const file = await this.getFile(key);
    return file?.size ?? 0;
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
