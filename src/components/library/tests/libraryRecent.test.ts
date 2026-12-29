import { gzipSync } from 'node:zlib';
import { h, render } from 'preact';
import { act } from 'preact/test-utils';
import { describe, expect, it, vi } from 'vitest';
import { setPlatformFileStore } from '@/platform';
import { createMemoryFileStore } from '@/platform/tests/memoryFileStore';
import { nodeCompute } from '@/platform/tests/nodePlatform';
import {
  CacheManager,
  getBookChapters,
  getBookMetadata,
  getBookState,
  getConnectionStore,
  getPersistedProgressIndex,
  putBookMetadata,
  putBookState,
  putChaptersBatch,
  putPersistedProgressIndex,
} from '@/storage';
import {
  configureCloudSyncEngine,
  type ProgressIndexEntry,
  resetCloudSyncEngineForTests,
  upsertLocalProgressIndexForBook,
} from '@/sync';
import { formatShortDate, LibraryView } from '@/components/LibraryView';
import {
  useLibraryHost,
  deferred,
  createMockSyncProvider,
  makeBook,
  confirmAction,
  openRemoveHistory,
} from './libraryHarness';

describe('Library recent books', () => {
  let host: HTMLDivElement;
  useLibraryHost((mountedHost) => {
    host = mountedHost;
  });

  it('renders Recent before quota scans finish and ignores an older scan after refresh', async () => {
    await putBookMetadata(makeBook());
    const breakdown = await new CacheManager().getStorageBreakdown();
    const slow = deferred<typeof breakdown>();
    const stats = vi
      .spyOn(CacheManager.prototype, 'getStorageBreakdown')
      .mockReturnValueOnce(slow.promise)
      .mockResolvedValue({ ...breakdown, bookCacheBytes: 123 });
    try {
      render(h(LibraryView, {}), host);
      await vi.waitFor(() =>
        expect(host.querySelector('[data-testid="book-row-book-hash-1"]')).not.toBeNull()
      );
      expect(stats).toHaveBeenCalledTimes(1);
      expect(host.querySelector('[data-testid="book-cache-size"]')?.textContent).toBe('—');
      host.querySelector<HTMLButtonElement>('[data-testid="context-btn-book-hash-1"]')!.click();
      await vi.waitFor(() => {
        expect(host.querySelector('[data-testid="ctx-toggle-pin"]')).not.toBeNull();
      });
      host.querySelector<HTMLButtonElement>('[data-testid="ctx-toggle-pin"]')!.click();
      const cacheSize = () => host.querySelector('[data-testid="book-cache-size"]')?.textContent;
      await vi.waitFor(() => expect(cacheSize()).toContain('123'));
      await act(async () => {
        slow.resolve({ ...breakdown, bookCacheBytes: 456 });
      });
      expect(cacheSize()).toContain('123');
    } finally {
      stats.mockRestore();
    }
  });

  it('keeps the file size but changes cache status after clearing unpinned books', async () => {
    await putBookMetadata(
      makeBook({ pathHash: 'dune', syncBookId: 'bk_dune', contentHash: 'hash_dune' })
    );
    await putBookMetadata(
      makeBook({
        pathHash: 'pinned',
        isPinned: true,
        title: 'Pinned copy',
        fileName: 'Pinned.txt',
        relativePath: 'local/Pinned.txt',
        contentHash: 'hash_pinned',
      })
    );
    render(h(LibraryView, {}), host);
    const click = async (id: string) => {
      const selector = '[data-testid="' + id + '"]';
      await vi.waitFor(() => expect(host.querySelector(selector)).not.toBeNull());
      host.querySelector<HTMLButtonElement>(selector)!.click();
    };
    const check = async (id: string, status: string) => {
      await click('context-btn-' + id);
      await click('ctx-book-properties');
      await vi.waitFor(() => {
        expect(host.querySelector('[data-testid="properties-cache-status"]')?.textContent).toBe(
          status
        );
        expect(host.querySelector('[data-testid="properties-file-size"]')?.textContent).toBe(
          '2.0 KB'
        );
      });
      await click('book-info-panel');
    };
    await check('dune', 'Cached');
    await click('clear-unpinned-cache-btn');
    await click('confirm-dialog-confirm');
    await check('cloud:bk_dune', 'Not cached');
    await check('pinned', 'Pinned');
  });

  it.each([undefined, 4096])(
    'shows device availability and the known size for history-only entries (%s)',
    async (fileSize) => {
      await putPersistedProgressIndex([
        {
          bookId: 'remote',
          fileName: 'Remote.epub',
          pathSuffix: 'Remote.epub',
          contentHash: 'remote-hash',
          fileSize,
          p: 20,
          t: 1000,
        },
      ]);
      render(h(LibraryView, {}), host);
      const button = (id: string) =>
        host.querySelector<HTMLButtonElement>('[data-testid="' + id + '"]');
      await vi.waitFor(() => expect(button('context-btn-cloud:remote')).not.toBeNull());
      button('context-btn-cloud:remote')!.click();
      await vi.waitFor(() => expect(button('ctx-book-properties')).not.toBeNull());
      button('ctx-book-properties')!.click();
      await vi.waitFor(() =>
        expect(button('properties-cache-status')?.textContent).toBe('Not cached')
      );
      expect(button('properties-file-size')?.textContent).toBe(fileSize ? '4.0 KB' : 'Unknown');
      const pick = vi
        .spyOn(host.querySelector<HTMLInputElement>('[data-testid="file-input"]')!, 'click')
        .mockImplementation(() => {});
      button('properties-pin-btn')!.click();
      await vi.waitFor(() => expect(pick).toHaveBeenCalledOnce());
      expect(button('book-info-panel')).toBeNull();
    }
  );

  it('shows pinned books before ordinary history and preserves reading order in each section', async () => {
    for (let index = 0; index < 41; index += 1) {
      await putBookMetadata(
        makeBook({
          pathHash: `ordinary-${index}`,
          lastOpenedAt: 100 + index,
        })
      );
    }
    await putBookMetadata(makeBook({ pathHash: 'pin-older', isPinned: true, lastOpenedAt: 10 }));
    await putBookMetadata(makeBook({ pathHash: 'pin-newer', isPinned: true, lastOpenedAt: 20 }));

    const rows = () =>
      Array.from(host.querySelectorAll('[data-testid^="book-row-"]')).map((row) =>
        row.getAttribute('data-testid')
      );
    const headings = () =>
      Array.from(host.querySelectorAll('.recent-group-heading')).map(
        (heading) => heading.textContent
      );
    const renderLibrary = async () => {
      render(h(LibraryView, {}), host);
      await vi.waitFor(() => expect(rows()).toHaveLength(40));
    };

    await renderLibrary();
    expect(rows().slice(0, 4)).toEqual([
      'book-row-pin-newer',
      'book-row-pin-older',
      'book-row-ordinary-40',
      'book-row-ordinary-39',
    ]);
    expect(headings()).toEqual(['Pinned', 'Other books']);

    // Progress saves preserve open order within each section.
    await putBookState({ pathHash: 'ordinary-0', updatedAt: 200, percent: 5 });
    await putBookState({ pathHash: 'pin-older', updatedAt: 300, percent: 8 });
    render(null, host);
    await renderLibrary();
    expect(rows().slice(0, 4)).toEqual([
      'book-row-pin-newer',
      'book-row-pin-older',
      'book-row-ordinary-40',
      'book-row-ordinary-39',
    ]);

    for (const hash of ['pin-older', 'pin-newer']) {
      host.querySelector<HTMLButtonElement>(`[data-testid="context-btn-${hash}"]`)!.click();
      const unpin = await vi.waitFor(() => {
        const button = host.querySelector<HTMLButtonElement>('[data-testid="ctx-toggle-pin"]');
        expect(button?.textContent).toContain('Unpin');
        return button!;
      });
      unpin.click();
      await vi.waitFor(() => {
        expect(host.querySelector(`[data-testid="book-row-${hash}"] .badge-pinned`)).toBeNull();
      });
    }
    expect(headings()).toEqual([]);
    expect(rows().slice(0, 3)).toEqual([
      'book-row-ordinary-40',
      'book-row-ordinary-39',
      'book-row-ordinary-38',
    ]);
  });

  it('renders compact recent rows, tap-to-open, and pinning from the keyboard-accessible menu', async () => {
    const syncFiles = new Map<string, Uint8Array>();
    const progressEntries: ProgressIndexEntry[] = [
      {
        bookId: 'bk_cloud_only',
        contentHash: 'ch-cloud',
        pathSuffix: 'books/hyperion.epub',
        fileName: 'Hyperion.epub',
        sourceUri: 'alex@dropbox:/BOOKS/Hyperion.epub',
        providerHashes: { dropbox: 'dbx-hyperion' },
        title: 'Hyperion',
        author: 'Dan Simmons',
        p: 37.5,
        t: 9000,
      },
    ];
    syncFiles.set(
      'progress-index.json.gz',
      new Uint8Array(gzipSync(new TextEncoder().encode(JSON.stringify(progressEntries))))
    );

    const mockSyncProvider = createMockSyncProvider(syncFiles);

    configureCloudSyncEngine({
      getSyncProvider: () => mockSyncProvider,
      fileStore: createMemoryFileStore(),
      compute: nodeCompute,
    });

    await putBookMetadata(makeBook({ pathHash: 'local-dune', title: 'Dune', lastOpenedAt: 8000 }));
    await putBookState({ pathHash: 'local-dune', updatedAt: 8000, percent: 64.2 });

    render(h(LibraryView, {}), host);
    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="storage-quota"]')).not.toBeNull();
      expect(host.querySelector('[data-testid="book-row-local-dune"]')).not.toBeNull();
      expect(host.querySelector('[data-testid="book-row-cloud:bk_cloud_only"]')).not.toBeNull();
    });

    // Each source icon follows the progress and date in a separate group.
    expect(
      host.querySelector(
        '[data-testid="book-row-cloud:bk_cloud_only"] .book-row-status-meta > strong + span + .recent-book-source > [data-testid="book-status-cloud"]'
      )
    ).not.toBeNull();

    // The cache badge shares the source icon's group.
    expect(
      host.querySelector(
        '[data-testid="book-row-local-dune"] .recent-book-source > [data-testid="book-status-cached"] + [data-testid="book-status-source"][data-source-type="local"]'
      )
    ).not.toBeNull();
    expect(
      host
        .querySelector('[data-testid="book-row-cloud:bk_cloud_only"] .book-cover-placeholder')
        ?.textContent?.trim()
    ).toBe('EPUB');

    // No separate "Open" or "Delete" text buttons on rows
    const rowButtons = Array.from(
      host.querySelectorAll('[data-testid="book-row-local-dune"] button')
    ).map((b) => b.textContent?.trim());
    expect(rowButtons).not.toContain('Open');
    expect(rowButtons).not.toContain('Delete');

    const row = host.querySelector('[data-testid="book-row-local-dune"]')!;
    expect(row.querySelector('.book-row-status-meta')?.textContent).not.toContain('FB2');
    expect(row.querySelector('.recent-book-open')?.textContent).toBe('Dune');
    expect(row.querySelectorAll('button')).toHaveLength(2);
    row
      .querySelector('.recent-book-open')!
      .dispatchEvent(new KeyboardEvent('keydown', { key: 'F10', shiftKey: true, bubbles: true }));
    const pinBtn = await vi.waitFor(() => {
      const button = host.querySelector<HTMLButtonElement>('[data-testid="ctx-toggle-pin"]');
      expect(button?.textContent).toContain('Pin offline');
      return button!;
    });
    pinBtn.click();
    await vi.waitFor(async () => {
      expect((await getBookMetadata('local-dune'))?.isPinned).toBe(true);
    });
    expect(window.location.hash).toBe('#/library');

    // Context menu -> Remove from cache deletes cached metadata but preserves BookStateRecord
    (host.querySelector('[data-testid="context-btn-local-dune"]') as HTMLButtonElement).click();
    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="book-context-menu"]')).not.toBeNull();
    });

    (host.querySelector('[data-testid="ctx-remove-cache"]') as HTMLButtonElement).click();
    await confirmAction(host);
    await vi.waitFor(async () => {
      expect(await getBookMetadata('local-dune')).toBeUndefined();
      expect(await getBookState('local-dune')).toBeDefined();
    });

    // Tap-to-open directly navigates to Reader for a cached book
    await putBookMetadata(
      makeBook({ pathHash: 'tap-open-book', title: 'Solaris', lastOpenedAt: 9500 })
    );
    render(null, host);
    render(h(LibraryView, {}), host);
    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="book-row-tap-open-book"]')).not.toBeNull();
    });
    (host.querySelector('[data-testid="book-row-tap-open-book"]') as HTMLElement).click();
    await vi.waitFor(() => {
      expect(window.location.hash).toBe('#/reader/tap-open-book');
    });

    // Re-open Library and verify Remove from history removes cache AND BookStateRecord
    window.location.hash = '#/library';
    await putBookState({ pathHash: 'tap-open-book', updatedAt: 9500, percent: 15 });
    render(null, host);
    render(h(LibraryView, {}), host);
    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="context-btn-tap-open-book"]')).not.toBeNull();
    });
    await openRemoveHistory(host, 'tap-open-book');
    await vi.waitFor(() =>
      expect(document.activeElement?.getAttribute('data-testid')).toBe('confirm-dialog-cancel')
    );
    expect(host.querySelector('.confirm-dialog-message')?.textContent).toContain('Solaris');
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    await vi.waitFor(() => expect(host.querySelector('[data-testid="confirm-dialog"]')).toBeNull());
    expect((await getBookState('tap-open-book'))?.percent).toBe(15);
    await openRemoveHistory(host, 'tap-open-book');
    await vi.waitFor(() =>
      expect(host.querySelector('[data-testid="confirm-dialog"]')).not.toBeNull()
    );
    window.dispatchEvent(
      new PopStateEvent('popstate', {
        state: {
          folioOverlayDepth: Math.max(0, (window.history.state?.folioOverlayDepth ?? 1) - 1),
        },
      })
    );
    await vi.waitFor(() => expect(host.querySelector('[data-testid="confirm-dialog"]')).toBeNull());
    expect((await getBookState('tap-open-book'))?.percent).toBe(15);
    await openRemoveHistory(host, 'tap-open-book');
    await confirmAction(host);
    await vi.waitFor(async () => {
      expect(await getBookMetadata('tap-open-book')).toBeUndefined();
      expect(await getBookState('tap-open-book')).toBeUndefined();
    });
  });

  it('renders 650+ Recent books incrementally in batches of 40 via IntersectionObserver with lazy cover attributes', async () => {
    const entries: ProgressIndexEntry[] = Array.from({ length: 650 }, (_, i) => ({
      bookId: `bk_bulk_${i}`,
      contentHash: `hash_bulk_${i}`,
      pathSuffix: `books/book_${i}.epub`,
      fileName: `book_${i}.epub`,
      sourceUri: `alex@dropbox:/books/book_${i}.epub`,
      title: `Bulk Book ${i}`,
      author: 'Bulk Author',
      p: i % 100,
      t: 100_000 + i,
    }));
    await putPersistedProgressIndex(entries.reverse());

    let observerCallback: ((entries: Array<{ isIntersecting: boolean }>) => void) | null = null;
    const origGlobalIO = globalThis.IntersectionObserver;
    const origWindowIO = window.IntersectionObserver;
    class MockIntersectionObserver {
      constructor(cb: (entries: Array<{ isIntersecting: boolean }>) => void) {
        observerCallback = cb;
      }
      observe() {}
      disconnect() {}
      unobserve() {}
      takeRecords() {
        return [];
      }
    }
    vi.stubGlobal('IntersectionObserver', MockIntersectionObserver);
    Object.defineProperty(window, 'IntersectionObserver', {
      value: MockIntersectionObserver,
      configurable: true,
      writable: true,
    });

    try {
      render(h(LibraryView, {}), host);
      await vi.waitFor(() => {
        expect(host.querySelectorAll('[data-testid="cached-books-list"] > li').length).toBe(40);
        expect(host.querySelector('[data-testid="library-scroll-sentinel"]')).not.toBeNull();
        expect(observerCallback).not.toBeNull();
      });

      // Intersecting bottom sentinel renders next batch of 40 (80 total)
      observerCallback!([{ isIntersecting: true }]);
      await vi.waitFor(() => {
        expect(host.querySelectorAll('[data-testid="cached-books-list"] > li').length).toBe(80);
      });
      expect(host.querySelector('[data-testid="library-scroll-sentinel"]')).not.toBeNull();
    } finally {
      if (origGlobalIO) {
        vi.stubGlobal('IntersectionObserver', origGlobalIO);
      } else {
        vi.unstubAllGlobals();
      }
      if (origWindowIO) {
        Object.defineProperty(window, 'IntersectionObserver', {
          value: origWindowIO,
          configurable: true,
          writable: true,
        });
      }
    }
  });

  it('displays unsupported-format stub entries cleanly and shows toast without error when clicked', async () => {
    await putPersistedProgressIndex([
      {
        bookId: 'bk_stub_odt',
        contentHash: 'hash_stub_odt',
        pathSuffix: 'docs/отчёт.odt',
        fileName: 'отчёт.odt',
        sourceUri: 'local:/Docs/отчёт.odt',
        format: 'odt',
        title: 'отчёт',
        p: 38.4,
        t: 50_000,
      },
    ]);

    render(h(LibraryView, {}), host);
    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="book-row-cloud:bk_stub_odt"]')).not.toBeNull();
    });

    const stubRow = host.querySelector('[data-testid="book-row-cloud:bk_stub_odt"]') as HTMLElement;
    expect(stubRow.querySelector('.book-cover-placeholder')?.textContent?.trim()).toBe('ODT');
    expect(stubRow.textContent).toContain('38.4%');

    stubRow.click();
    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="library-toast"]')?.textContent).toContain('.odt');
    });

    expect(host.querySelector('[data-testid="parse-error"]')).toBeNull();
    expect(host.querySelector('[data-testid="uncached-book-prompt-modal"]')).toBeNull();
  });

  it('formats multi-year history dates unambiguously as zero-padded YY-MM-DD in rows and helper', async () => {
    const dt2022 = new Date(2022, 4, 11, 14, 30, 0).getTime();
    const dt2026 = new Date(2026, 11, 5, 23, 15, 0).getTime();
    const dt2009 = new Date(2009, 0, 3, 8, 0, 0).getTime();

    expect(formatShortDate(dt2022)).toBe('22-05-11');
    expect(formatShortDate(dt2026)).toBe('26-12-05');
    expect(formatShortDate(dt2009)).toBe('09-01-03');
    expect(formatShortDate(0)).toBe('');
    expect(formatShortDate(Number.NaN)).toBe('');

    await putPersistedProgressIndex([
      {
        bookId: 'bk_date_2022',
        contentHash: 'hash_date_2022',
        pathSuffix: 'books/old_2022.fb2',
        fileName: 'old_2022.fb2',
        sourceUri: 'local:/Books/old_2022.fb2',
        format: 'fb2',
        title: 'Old 2022 Book',
        p: 92.6,
        t: dt2022,
      },
    ]);

    render(h(LibraryView, {}), host);
    await vi.waitFor(() => {
      const row = host.querySelector('[data-testid="book-row-cloud:bk_date_2022"]');
      expect(row).not.toBeNull();
      expect(row?.textContent).toContain('22-05-11');
    });
  });

  it('preserves reading history, %, and anchor in Library Recent list after clearUnpinnedBookCache() even with no cloud sync connected', async () => {
    const fileStore = createMemoryFileStore();
    setPlatformFileStore(fileStore);
    resetCloudSyncEngineForTests();
    expect(getConnectionStore().getActiveSyncProvider()).toBeNull();

    const opfsKey = 'raw_local_foundation';
    const rawBytes = new TextEncoder().encode(
      '<FictionBook><body><section><p>Hello</p></section></body></FictionBook>'
    );
    await fileStore.writeBytes(opfsKey, rawBytes);

    const book = makeBook({
      pathHash: 'local-foundation-hash',
      opfsKey,
      relativePath: 'local/Foundation.fb2',
      fileName: 'Foundation.fb2',
      title: 'Foundation',
      authors: ['Isaac Asimov'],
      chapterCount: 3,
      isPinned: false,
      lastOpenedAt: 80_000,
    });
    await putBookMetadata(book);
    await putChaptersBatch([
      {
        pathHash: book.pathHash,
        chapterIndex: 0,
        chapterId: 'sec-0',
        title: 'Part I',
        html: '<p data-block="0">Hari Seldon</p>',
        charCount: 11,
        cumulativeCharOffset: 0,
        blockCount: 1,
      },
    ]);

    const savedState = {
      pathHash: book.pathHash,
      updatedAt: 90_000,
      percent: 61.8,
      anchor: {
        chapterId: 'sec-2',
        chapterIndex: 2,
        blockIndex: 4,
        charOffset: 7,
        contextBefore: 'galactic ',
        contextAfter: 'empire',
        globalPercent: 61.8,
        updatedAt: 90_000,
      },
    };
    await putBookState(savedState);
    await upsertLocalProgressIndexForBook(book, savedState);

    const cacheMgr = new CacheManager(fileStore);
    await cacheMgr.clearUnpinnedBookCache();

    // Cached binary, book metadata row, and parsed chapters must be deleted.
    expect(await fileStore.exists(opfsKey)).toBe(false);
    expect(await getBookMetadata(book.pathHash)).toBeUndefined();
    expect(await getBookChapters(book.pathHash)).toHaveLength(0);

    // Reading history entry with % and ReadingAnchor MUST remain preserved locally.
    const idxAfterClear = await getPersistedProgressIndex();
    expect(idxAfterClear).toHaveLength(1);
    expect(idxAfterClear[0]!.title).toBe('Foundation');
    expect(idxAfterClear[0]!.p).toBe(61.8);
    expect(idxAfterClear[0]!.anchor?.chapterId).toBe('sec-2');

    render(h(LibraryView, {}), host);
    await vi.waitFor(() => {
      const keptRow = host.querySelector(
        `[data-testid="book-row-cloud:${idxAfterClear[0]!.bookId}"]`
      );
      expect(keptRow).not.toBeNull();
      expect(keptRow?.textContent).toContain('Foundation');
      expect(keptRow?.textContent).toContain('61.8%');
    });
  });
});
