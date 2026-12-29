import { type DBSchema, type IDBPDatabase, openDB } from 'idb';
import type {
  AssetRecord,
  BookMetadata,
  BookStateRecord,
  ChapterRecord,
  FootnoteRecord,
  SyncQueueItem,
} from '@/types/book';
import type { CustomAssetRecord } from '@/types/reader';
import type { CloudFileEntry } from '../providers';
import { advanceProgressIndexRevision } from './syncCacheKeys';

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
  revision?: string;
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
  advanceProgressIndexRevision();
}

export async function clearFolioDBDataForTests(): Promise<void> {
  const db = await getFolioDB();
  advanceProgressIndexRevision();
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
