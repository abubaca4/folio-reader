import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getPlatform } from '@/platform';
import { CacheManager, CacheQuotaExceededError } from './cacheManager';
import {
  getBookChapters,
  getBookMetadata,
  getBookState,
  IndexedDBFallbackFileStore,
  listBooks,
  listCustomAssets,
  putBookMetadata,
  putBookState,
  putChaptersBatch,
  putCustomAsset,
  resetFolioDBForTests,
} from './db';
import { sanitizeOpfsKey } from './opfsStore';
import { loadReaderSettings, saveReaderSettings } from './settingsStore';
import type { BookMetadata } from '@/types/book';

function makeBook(overrides: Partial<BookMetadata>): BookMetadata {
  const pathHash = overrides.pathHash ?? 'hash_default';
  return {
    pathHash,
    relativePath: `local/${pathHash}.fb2`,
    fileName: `${pathHash}.fb2`,
    format: 'fb2',
    title: `Book ${pathHash}`,
    authors: ['Author'],
    genres: [],
    chapterCount: 1,
    totalChars: 1000,
    fileSize: 100 * 1024 * 1024,
    isPinned: false,
    lastOpenedAt: 1000,
    addedAt: 1000,
    opfsKey: `opfs_${pathHash}`,
    toc: [],
    ...overrides,
  };
}

describe('storage & LRU cache manager', () => {
  beforeEach(async () => {
    resetFolioDBForTests();
    const dbs = await indexedDB.databases();
    for (const info of dbs) {
      if (info.name) {
        await new Promise<void>((resolve, reject) => {
          const req = indexedDB.deleteDatabase(info.name!);
          req.onsuccess = () => resolve();
          req.onerror = () => reject(req.error);
          req.onblocked = () => resolve();
        });
      }
    }
  });

  it('sanitizes OPFS keys safely', () => {
    expect(sanitizeOpfsKey('folder/book (1).fb2')).toBe('folder_book__1_.fb2');
    expect(sanitizeOpfsKey('')).toBe('book_file');
  });

  it('evicts oldest unpinned books first while preserving pinned books and reading states', async () => {
    const store = new IndexedDBFallbackFileStore();
    const cache = new CacheManager(store);

    const b1 = makeBook({ pathHash: 'b1', lastOpenedAt: 100, fileSize: 300 * 1024 * 1024, isPinned: false });
    const b2 = makeBook({ pathHash: 'b2', lastOpenedAt: 50, fileSize: 300 * 1024 * 1024, isPinned: true });
    const b3 = makeBook({ pathHash: 'b3', lastOpenedAt: 200, fileSize: 300 * 1024 * 1024, isPinned: false });

    for (const b of [b1, b2, b3]) {
      await putBookMetadata(b);
      await store.writeBytes(b.opfsKey!, new Uint8Array([1, 2, 3]));
      await putChaptersBatch([
        {
          pathHash: b.pathHash,
          chapterIndex: 0,
          chapterId: 'ch0',
          title: 'Ch 1',
          html: '<p>Hello</p>',
          charCount: 5,
          cumulativeCharOffset: 0,
          blockCount: 1,
        },
      ]);
      await putBookState({ pathHash: b.pathHash, updatedAt: 999, percent: 42.5 });
    }

    // Soft limit 500 MB: total is 900 MB, so oldest unpinned (b1) should be evicted, then b3 if needed.
    const result = await cache.enforceSoftLimit('500mb', 'b3');
    expect(result.evictedPathHashes).toEqual(['b1']);
    expect(await getBookMetadata('b1')).toBeUndefined();
    expect(await getBookChapters('b1')).toEqual([]);
    expect(await store.exists('opfs_b1')).toBe(false);

    // Pinned b2 and protected b3 remain intact.
    expect(await getBookMetadata('b2')).toBeDefined();
    expect(await getBookMetadata('b3')).toBeDefined();

    // Reading state for evicted b1 is preserved!
    expect(await getBookState('b1')).toEqual({ pathHash: 'b1', updatedAt: 999, percent: 42.5 });
    expect((await listBooks()).map((b) => b.pathHash)).toEqual(['b3', 'b2']);
  });

  it('recovers from QuotaExceededError by evicting unpinned books and retrying', async () => {
    const store = new IndexedDBFallbackFileStore();
    const cache = new CacheManager(store);

    await putBookMetadata(makeBook({ pathHash: 'old_unpinned', lastOpenedAt: 10 }));
    await store.writeBytes('opfs_old_unpinned', new Uint8Array([9]));

    let attempts = 0;
    const value = await cache.runWithQuotaRecovery(async () => {
      attempts += 1;
      if (attempts === 1) {
        throw new DOMException('Quota exceeded', 'QuotaExceededError');
      }
      return 'ok';
    });

    expect(value).toBe('ok');
    expect(attempts).toBe(2);
    expect(await getBookMetadata('old_unpinned')).toBeUndefined();
  });

  it('throws CacheQuotaExceededError when no unpinned books can be evicted', async () => {
    const store = new IndexedDBFallbackFileStore();
    const cache = new CacheManager(store);

    await expect(
      cache.runWithQuotaRecovery(async () => {
        throw new DOMException('Quota exceeded', 'QuotaExceededError');
      })
    ).rejects.toBeInstanceOf(CacheQuotaExceededError);
  });

  it('separates Book Cache bytes from App & Service Data and clears each independently', async () => {
    const store = new IndexedDBFallbackFileStore();
    const cache = new CacheManager(store);
    const platform = getPlatform();
    const estSpy = vi.spyOn(platform, 'estimateStorage').mockResolvedValue({
      usage: 5 * 1024 * 1024,
      quota: 100 * 1024 * 1024,
      persisted: false,
    });

    try {
      // With 0 books cached, bookCacheBytes MUST be 0 even when browser reports 5 MB usage (e.g. SW shell).
      await putBookState({ pathHash: 'orphan-state', updatedAt: 1000, percent: 25 });
      await putCustomAsset({
        id: 'font-1',
        kind: 'font',
        name: 'CustomFont',
        fileName: 'custom.woff2',
        mimeType: 'font/woff2',
        blob: new Blob([new Uint8Array(2048)]),
        data: new ArrayBuffer(2048),
        addedAt: 1000,
      });

      const emptyBooksBreakdown = await cache.getStorageBreakdown();
      expect(emptyBooksBreakdown.bookCount).toBe(0);
      expect(emptyBooksBreakdown.bookCacheBytes).toBe(0);
      expect(emptyBooksBreakdown.readingStatesCount).toBe(1);
      expect(emptyBooksBreakdown.readingStatesBytes).toBeGreaterThan(0);
      expect(emptyBooksBreakdown.customAssetsCount).toBe(1);
      expect(emptyBooksBreakdown.customAssetsBytes).toBe(2048);
      expect(emptyBooksBreakdown.appShellBytes).toBeGreaterThan(4 * 1024 * 1024);

      // Add 1 pinned + 1 unpinned book and verify clearUnpinned() leaves states & customAssets untouched.
      const pinned = makeBook({ pathHash: 'pinned-1', isPinned: true, fileSize: 1000 });
      const unpinned = makeBook({ pathHash: 'unpinned-1', isPinned: false, fileSize: 2000 });
      await putBookMetadata(pinned);
      await putBookMetadata(unpinned);
      await store.writeBytes(pinned.opfsKey!, new Uint8Array(1000));
      await store.writeBytes(unpinned.opfsKey!, new Uint8Array(2000));
      await putChaptersBatch([
        {
          pathHash: unpinned.pathHash,
          chapterIndex: 0,
          chapterId: 'c0',
          title: 'Ch',
          html: '<p>Hi</p>',
          charCount: 2,
          cumulativeCharOffset: 0,
          blockCount: 1,
        },
      ]);

      const withBooks = await cache.getStorageBreakdown();
      expect(withBooks.bookCount).toBe(2);
      expect(withBooks.pinnedBookCount).toBe(1);
      expect(withBooks.unpinnedBookCount).toBe(1);
      expect(withBooks.bookCacheBytes).toBe(3000 + ('<p>Hi</p>'.length + 'Ch'.length) * 2);
      expect(withBooks.unpinnedBookCacheBytes).toBe(2000 + ('<p>Hi</p>'.length + 'Ch'.length) * 2);

      await cache.clearUnpinned();
      expect(await getBookMetadata('unpinned-1')).toBeUndefined();
      expect(await getBookMetadata('pinned-1')).toBeDefined();
      expect(await getBookState('orphan-state')).toBeDefined();
      expect(await listCustomAssets()).toHaveLength(1);

      // clearAppAndServiceData() clears states, customAssets & settings while preserving cached books.
      saveReaderSettings({ ...loadReaderSettings(), fontSize: 24 });
      await cache.clearAppAndServiceData();
      expect(await getBookMetadata('pinned-1')).toBeDefined();
      expect(await getBookState('orphan-state')).toBeUndefined();
      expect(await listCustomAssets()).toHaveLength(0);
      expect(loadReaderSettings().fontSize).toBe(18);
    } finally {
      estSpy.mockRestore();
    }
  });
});
