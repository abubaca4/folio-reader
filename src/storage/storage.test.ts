import 'fake-indexeddb/auto';
import { deleteTestDatabases } from '@/storage/tests/database';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getPlatform } from '@/platform';
import { CacheManager, CacheQuotaExceededError, removeBookPayload } from './cacheManager';
import {
  computeThumbnailDimensions,
  ensureCoverThumbnailForBook,
  ensureCoverThumbnailFromBlob,
  generateCoverThumbnailBlob,
} from './coverThumbnails';
import {
  estimateAppServiceData,
  getBookChapters,
  getBookMetadata,
  getBookState,
  getCoverThumbnail,
  getFolioDB,
  getPersistedProgressIndex,
  IndexedDBFallbackFileStore,
  listBooks,
  listCustomAssets,
  putBookMetadata,
  putBookState,
  putChaptersBatch,
  putCoverThumbnail,
  putCustomAsset,
  putPersistedProgressIndex,
  resetFolioDBForTests,
} from './db';
import { OPFSFileStore, sanitizeOpfsKey } from './opfsStore';
import { clearPdfPasswords, recallPdfPassword, rememberPdfPassword } from '@/parsers/pdfPassword';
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
    await deleteTestDatabases();
  });

  it('sanitizes OPFS keys safely', () => {
    expect(sanitizeOpfsKey('folder/book (1).fb2')).toBe('folder_book__1_.fb2');
    expect(sanitizeOpfsKey('')).toBe('book_file');
  });

  it('calls OPFS chunk progress with the options object as its receiver', async () => {
    const writable = { write: vi.fn(), close: vi.fn() };
    const dir = { getFileHandle: async () => ({ createWritable: async () => writable }) };
    vi.stubGlobal('navigator', {
      storage: { getDirectory: async () => ({ getDirectoryHandle: async () => dir }) },
    });
    const options = {
      bytes: 0,
      onChunkBytes(bytes: number) {
        this.bytes += bytes;
      },
    };
    try {
      const data = new Uint8Array([1, 2, 3]);
      await expect(new OPFSFileStore().writeChunkAtOffset('book', 0, data, options)).resolves.toBe(
        3
      );
      expect(options.bytes).toBe(3);
      expect(writable.write).toHaveBeenCalledWith(data.buffer);
      expect(writable.close).toHaveBeenCalledOnce();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('evicts oldest unpinned books first while preserving pinned books and reading states', async () => {
    const store = new IndexedDBFallbackFileStore();
    const cache = new CacheManager(store);

    const b1 = makeBook({
      pathHash: 'b1',
      lastOpenedAt: 100,
      fileSize: 300 * 1024 * 1024,
      isPinned: false,
    });
    const b2 = makeBook({
      pathHash: 'b2',
      lastOpenedAt: 50,
      fileSize: 300 * 1024 * 1024,
      isPinned: true,
    });
    const b3 = makeBook({
      pathHash: 'b3',
      lastOpenedAt: 200,
      fileSize: 300 * 1024 * 1024,
      isPinned: false,
    });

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

  it('does not resurrect a book removed while pinning waits for persistence', async () => {
    const cache = new CacheManager(new IndexedDBFallbackFileStore());
    const book = makeBook({ pathHash: 'pending-pin' });
    await putBookMetadata(book);
    let resume!: (persisted: boolean) => void;
    let started!: () => void;
    const waiting = new Promise<void>((resolve) => {
      started = resolve;
    });
    vi.spyOn(cache, 'ensurePersistentStorage').mockImplementation(
      () =>
        new Promise((resolve) => {
          resume = resolve;
          started();
        })
    );
    const pin = cache.setPinned(book.pathHash, true);
    await waiting;
    await cache.removeFromHistory(book.pathHash);
    resume(true);
    expect(await pin).toBeUndefined();
    expect(await getBookMetadata(book.pathHash)).toBeUndefined();
  });

  it('clears the saved PDF password together with the history entry, but keeps it on cache eviction', async () => {
    clearPdfPasswords();
    const cache = new CacheManager(new IndexedDBFallbackFileStore());
    const book = makeBook({
      pathHash: 'pdf-password-book',
      format: 'pdf',
      fileName: 'pdf-password-book.pdf',
    });
    await putBookMetadata(book);
    rememberPdfPassword(book.pathHash, 'secret');
    await cache.evictBook(book.pathHash);
    expect(recallPdfPassword(book.pathHash)).toBe('secret');
    await cache.removeFromHistory(book.pathHash);
    expect(recallPdfPassword(book.pathHash)).toBeUndefined();
  });

  it('does not let a stale touch overwrite a newer pin or resurrect deleted metadata', async () => {
    const cache = new CacheManager(new IndexedDBFallbackFileStore());
    const book = makeBook({ pathHash: 'pending-touch' });
    await putBookMetadata(book);
    const touch = cache.touchBookOpened(book.pathHash);
    // Queue a replacement transaction directly behind the touch read, before its result arrives.
    const db = await getFolioDB();
    await db.put('books', { ...book, isPinned: true, title: 'Updated' });
    await touch;
    expect(await getBookMetadata(book.pathHash)).toMatchObject({
      isPinned: true,
      title: 'Updated',
    });

    const secondTouch = cache.touchBookOpened(book.pathHash);
    await getFolioDB();
    await db.delete('books', book.pathHash);
    await secondTouch;
    expect(await getBookMetadata(book.pathHash)).toBeUndefined();
  });

  it.each(['history', 'lru', 'payload'] as const)(
    'keeps the pinned archive sibling after %s removal',
    async (mode) => {
      const store = new IndexedDBFallbackFileStore();
      const cache = new CacheManager(store);
      const key = 'anthology.zip';
      const books = ['first', 'second'].map((name, i) =>
        makeBook({
          pathHash: name,
          syncBookId: name,
          opfsKey: key,
          archiveInnerPath: `${name}.fb2`,
          relativePath: `${key}::${name}.fb2`,
          sourceUri: `webdav:/${key}`,
          contentHash: name,
          fileSize: 300 * 1024 * 1024,
          isPinned: i === 1,
        })
      );
      await store.writeBytes(key, new Uint8Array([1, 2, 3]));
      await putPersistedProgressIndex(
        books.map((b) => ({
          bookId: b.pathHash,
          contentHash: b.pathHash,
          fileName: b.fileName,
          pathSuffix: b.relativePath,
          sourceUri: b.sourceUri,
          p: 42,
          t: 1000,
        }))
      );
      for (const book of books) {
        await putBookMetadata(book);
        await putBookState({ pathHash: book.pathHash, percent: 42, updatedAt: 1000 });
        await putChaptersBatch([
          {
            pathHash: book.pathHash,
            chapterIndex: 0,
            chapterId: 'ch',
            title: 'Ch',
            html: '<p>Hello</p>',
            charCount: 5,
            cumulativeCharOffset: 0,
            blockCount: 1,
          },
        ]);
      }

      if (mode === 'history') await cache.removeFromHistory('first');
      else if (mode === 'lru') await cache.enforceSoftLimit('500mb');
      else await removeBookPayload('first', store);
      expect(await store.exists(key)).toBe(true);
      expect(await getBookMetadata('first')).toBeUndefined();
      expect(await getBookChapters('first')).toHaveLength(0);
      expect(await getBookMetadata('second')).toMatchObject({ isPinned: true, opfsKey: key });
      expect(await getBookChapters('second')).toHaveLength(1);
      expect(await getBookState('second')).toMatchObject({ percent: 42 });
      expect(Boolean(await getBookState('first'))).toBe(mode !== 'history');
      expect((await getPersistedProgressIndex()).map((e) => e.bookId).sort()).toEqual(
        mode === 'history' ? ['second'] : ['first', 'second']
      );

      await removeBookPayload('second', store);
      expect(await store.exists(key)).toBe(false);
    }
  );

  it('unlinks the last shared file exactly once when both removals run concurrently', async () => {
    const store = new IndexedDBFallbackFileStore();
    const key = 'concurrent.zip';
    await store.writeBytes(key, new Uint8Array([1]));
    for (const pathHash of ['a', 'b']) await putBookMetadata(makeBook({ pathHash, opfsKey: key }));
    const unlink = vi.spyOn(store, 'deleteFile');
    await Promise.all(['a', 'b'].map((id) => removeBookPayload(id, store)));
    expect(unlink).toHaveBeenCalledTimes(1);
    expect(await store.exists(key)).toBe(false);
  });

  it('recovers from QuotaExceededError by evicting unpinned books and retrying', async () => {
    const store = new IndexedDBFallbackFileStore();
    const cache = new CacheManager(store);

    await putBookMetadata(makeBook({ pathHash: 'old_unpinned', lastOpenedAt: 10 }));
    await store.writeBytes('opfs_old_unpinned', new Uint8Array([9]));
    for (const [pathHash, lastOpenedAt] of [
      ['protected', 1],
      ['pinned', 2],
      ['second', 20],
      ['third', 30],
      ['newest', 40],
    ] as const) {
      await putBookMetadata(makeBook({ pathHash, lastOpenedAt, isPinned: pathHash === 'pinned' }));
    }

    let attempts = 0;
    const value = await cache.runWithQuotaRecovery(
      async () => {
        attempts += 1;
        if (attempts <= 2) {
          throw new DOMException('Quota exceeded', 'QuotaExceededError');
        }
        return 'ok';
      },
      { protectedPathHash: 'protected' }
    );

    expect(value).toBe('ok');
    expect(attempts).toBe(3);
    expect((await listBooks()).map((b) => b.pathHash)).toEqual([
      'newest',
      'third',
      'pinned',
      'protected',
    ]);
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
      await putCoverThumbnail({
        bookId: 'bk_est_thumb',
        blob: new Blob([new Uint8Array(512)], { type: 'image/webp' }),
        mimeType: 'image/webp',
        width: 120,
        height: 180,
        updatedAt: 1000,
      });

      const serviceEstimate = await estimateAppServiceData();
      expect(serviceEstimate.coverThumbnailsCount).toBe(1);
      expect(serviceEstimate.coverThumbnailsBytes).toBe(512);

      const emptyBooksBreakdown = await cache.getStorageBreakdown();
      expect(emptyBooksBreakdown.bookCount).toBe(0);
      expect(emptyBooksBreakdown.bookCacheBytes).toBe(0);
      expect(emptyBooksBreakdown.readingStatesCount).toBe(1);
      expect(emptyBooksBreakdown.readingStatesBytes).toBeGreaterThan(0);
      expect(emptyBooksBreakdown.customAssetsCount).toBe(1);
      expect(emptyBooksBreakdown.customAssetsBytes).toBe(2048);
      expect(emptyBooksBreakdown.coverThumbnailsCount).toBe(1);
      expect(emptyBooksBreakdown.coverThumbnailsBytes).toBe(512);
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

  it('preserves a thumbnail written at the same timestamp during a forced decode failure', async () => {
    const bookId = 'same-cover-id';
    const record = {
      bookId,
      blob: new Blob(['thumbnail'], { type: 'image/webp' }),
      mimeType: 'image/webp',
      width: 100,
      height: 150,
      updatedAt: 10,
    } as const;
    const replacement = new Blob(['broken source'], { type: 'image/png' });
    await putCoverThumbnail(record);
    await expect(
      ensureCoverThumbnailFromBlob(bookId, replacement, {
        force: true,
        decode: async () => {
          throw new Error('decoder interrupted');
        },
      })
    ).rejects.toThrow('decoder interrupted');
    expect((await getCoverThumbnail(bookId))?.updatedAt).toBe(10);

    expect(
      await ensureCoverThumbnailFromBlob(bookId, replacement, {
        force: true,
        decode: async () => {
          await putCoverThumbnail({ ...record, width: 101 });
          return null;
        },
      })
    ).toBeNull();
    expect(await getCoverThumbnail(bookId)).toMatchObject({ updatedAt: 10, width: 101 });

    expect(
      await ensureCoverThumbnailFromBlob(bookId, replacement, {
        force: true,
        decode: async () => null,
      })
    ).toBeNull();
    expect(await getCoverThumbnail(bookId)).toBeUndefined();
  });

  it('clears a stale same-ID thumbnail only on forced refresh of a missing asset', async () => {
    const bookId = 'missing-cover';
    const meta = { pathHash: 'book-edition', coverAssetId: 'absent.png', syncBookId: bookId };
    await putCoverThumbnail({
      bookId,
      blob: new Blob(['thumbnail'], { type: 'image/webp' }),
      mimeType: 'image/webp',
      width: 100,
      height: 150,
      updatedAt: 10,
    });
    expect(await ensureCoverThumbnailForBook(meta)).toBeNull();
    expect(await getCoverThumbnail(bookId)).toBeDefined();

    const db = await getFolioDB();
    const read = db.get.bind(db);
    const spy = vi.spyOn(db, 'get').mockImplementation(async (store, key) => {
      if (store === 'assets') throw new Error('asset storage failed');
      return read(store, key);
    });
    try {
      await expect(ensureCoverThumbnailForBook(meta, bookId, { force: true })).rejects.toThrow(
        'asset storage failed'
      );
      expect(await getCoverThumbnail(bookId)).toBeDefined();
    } finally {
      spy.mockRestore();
    }

    expect(await ensureCoverThumbnailForBook(meta, bookId, { force: true })).toBeNull();
    expect(await getCoverThumbnail(bookId)).toBeUndefined();
  });

  it('downscales cover thumbnails within 160x240 as WebP/JPEG (never PNG) and preserves them across book eviction', async () => {
    // 1. Aspect ratio & no-upscale dimension math
    expect(computeThumbnailDimensions(800, 400)).toEqual({ width: 160, height: 80 });
    expect(computeThumbnailDimensions(600, 1200)).toEqual({ width: 120, height: 240 });
    expect(computeThumbnailDimensions(90, 120)).toEqual({ width: 90, height: 120 });

    // 2. Canvas WebP (q=0.78) -> JPEG (q=0.80) fallback, rejecting PNG-only responses
    const origCreateElement = document.createElement.bind(document);
    let requestedFormats: Array<{ type: string; quality: unknown }> = [];
    let simulateWebpSupported = true;
    let simulateJpegSupported = true;

    vi.spyOn(document, 'createElement').mockImplementation(((tagName: string) => {
      if (tagName.toLowerCase() !== 'canvas') {
        return origCreateElement(tagName);
      }
      return {
        width: 0,
        height: 0,
        getContext: () => ({
          drawImage: () => {},
          fillRect: () => {},
          fillStyle: '#fff',
          imageSmoothingEnabled: true,
          imageSmoothingQuality: 'high',
        }),
        toBlob: (cb: (b: Blob | null) => void, mime = 'image/png', quality?: number) => {
          requestedFormats.push({ type: mime, quality });
          if (mime === 'image/webp' && simulateWebpSupported) {
            cb(new Blob([new Uint8Array([1, 2, 3])], { type: 'image/webp' }));
            return;
          }
          if (mime === 'image/jpeg' && simulateJpegSupported) {
            cb(new Blob([new Uint8Array([4, 5, 6])], { type: 'image/jpeg' }));
            return;
          }
          // Simulate browser returning PNG fallback instead of requested lossy format
          cb(new Blob([new Uint8Array([7, 8, 9])], { type: 'image/png' }));
        },
      } as unknown as HTMLCanvasElement;
    }) as typeof document.createElement);

    const origOffscreen = (globalThis as { OffscreenCanvas?: unknown }).OffscreenCanvas;
    (globalThis as { OffscreenCanvas?: unknown }).OffscreenCanvas = undefined;

    try {
      const fakeSource = new Blob([new Uint8Array([1, 2, 3])], { type: 'image/png' });
      const decodeMock = async () => ({
        width: 480,
        height: 960,
        draw: () => {},
      });

      const webpRes = await generateCoverThumbnailBlob(fakeSource, { decode: decodeMock });
      expect(webpRes?.mimeType).toBe('image/webp');
      expect(webpRes?.width).toBe(120);
      expect(webpRes?.height).toBe(240);
      expect(requestedFormats[0]).toEqual({ type: 'image/webp', quality: 0.78 });

      requestedFormats = [];
      simulateWebpSupported = false;
      const jpegRes = await generateCoverThumbnailBlob(fakeSource, { decode: decodeMock });
      expect(jpegRes?.mimeType).toBe('image/jpeg');
      expect(jpegRes?.width).toBe(120);
      expect(jpegRes?.height).toBe(240);
      expect(requestedFormats).toEqual([
        { type: 'image/webp', quality: 0.78 },
        { type: 'image/jpeg', quality: 0.8 },
      ]);

      simulateJpegSupported = false;
      const noneRes = await generateCoverThumbnailBlob(fakeSource, { decode: decodeMock });
      expect(noneRes).toBeNull();
    } finally {
      (globalThis as { OffscreenCanvas?: unknown }).OffscreenCanvas = origOffscreen;
      vi.restoreAllMocks();
    }

    // 3. IndexedDB persistence across book eviction vs deletion on removeFromHistory / clearAppAndServiceData
    const cache = new CacheManager(new IndexedDBFallbackFileStore());
    await putBookMetadata(
      makeBook({
        pathHash: 'thumb-persist-book',
        syncBookId: 'bk_thumb_persist',
        isPinned: false,
      })
    );
    await putCoverThumbnail({
      bookId: 'bk_thumb_persist',
      blob: new Blob([new Uint8Array([11, 22, 33])], { type: 'image/webp' }),
      mimeType: 'image/webp',
      width: 120,
      height: 180,
      updatedAt: 5000,
    });

    await cache.removeBookFromCache('thumb-persist-book');
    expect(await getBookMetadata('thumb-persist-book')).toBeUndefined();
    const afterEvict = await getCoverThumbnail('bk_thumb_persist');
    expect(afterEvict?.mimeType).toBe('image/webp');
    expect(afterEvict?.blob?.size).toBe(3);

    // clearAppAndServiceData clears coverThumbnails too
    await cache.clearAppAndServiceData();
    expect(await getCoverThumbnail('bk_thumb_persist')).toBeUndefined();

    // removeFromHistory permanently deletes the book's thumbnail
    await putBookMetadata(
      makeBook({
        pathHash: 'thumb-delete-book',
        syncBookId: 'bk_thumb_delete',
      })
    );
    await putCoverThumbnail({
      bookId: 'bk_thumb_delete',
      blob: new Blob([new Uint8Array([99, 88])], { type: 'image/jpeg' }),
      mimeType: 'image/jpeg',
      width: 100,
      height: 150,
      updatedAt: 6000,
    });
    await cache.removeFromHistory('thumb-delete-book');
    expect(await getCoverThumbnail('bk_thumb_delete')).toBeUndefined();
  });
});
