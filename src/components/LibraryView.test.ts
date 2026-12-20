import 'fake-indexeddb/auto';
import { gzipSync, gunzipSync } from 'node:zlib';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { h, render } from 'preact';
import { act } from 'preact/test-utils';
import * as cloudLoader from '@/sync/cloudBookLoader';
import * as parserClient from '@/parsers/import/client';
import type { IngestResult } from '@/parsers';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { getPlatform, setPlatformFileStore } from '@/platform';
import type { HeavyComputeAdapter, LocalFileStore } from '@/platform/types';
import {
  CacheManager,
  clearFolioDBDataForTests,
  clearPersistedSyncCache,
  clearSyncQueue,
  CloudStorageError,
  ConnectionStore,
  type DropboxKeyValueStorage,
  getBookChapters,
  getBookMetadata,
  getBookState,
  getCachedDirectoryListing,
  getConnectionStore,
  getCoverThumbnail,
  getPersistedProgressIndex,
  putBookMetadata,
  putBookState,
  putCachedDirectoryListing,
  putChaptersBatch,
  putCoverThumbnail,
  putPersistedProgressIndex,
  resetConnectionStoreForTests,
  resetFolioDBForTests,
  setConnectionStoreForTests,
} from '@/storage';
import type { BookSourceProvider, CloudFileEntry, SyncProvider } from '@/storage/providers';
import { DropboxProvider } from '@/storage/dropbox/DropboxProvider';
import {
  configureCloudSyncEngine,
  getLocalMetadataCatalog,
  getMetadataCatalogPathForSource,
  PROGRESS_INDEX_PATH,
  type ProgressIndexEntry,
  resetCloudSyncEngineForTests,
  saveLocalMetadataCatalog,
  upsertLocalProgressIndexForBook,
} from '@/sync';
import { computePathHash } from '@/utils/pathHash';
import type { BookMetadata } from '@/types/book';
import {
  CloudBrowserView,
  readSavedCloudSort,
  readSavedCloudViewMode,
  resetSavedCloudViewModeForTests,
  SEARCH_CACHE_TTL_MS,
  sortCloudEntries,
} from './library/CloudBrowserView';
import { CloudConnectionsModal } from './library/CloudConnectionsModal';
import { MetadataCatalogScanControl } from './library/MetadataCatalogScanControl';
import { formatShortDate, LibraryView } from './LibraryView';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function createMemoryKV(initial: Record<string, string> = {}): DropboxKeyValueStorage {
  const map = new Map<string, string>(Object.entries(initial));
  return {
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => {
      map.set(k, v);
    },
    removeItem: (k) => {
      map.delete(k);
    },
  };
}

function createMemoryFileStore(): LocalFileStore {
  const files = new Map<string, Uint8Array>();
  return {
    async writeFromStream(key, stream) {
      const reader = stream.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          chunks.push(new Uint8Array(value));
          total += value.byteLength;
        }
      }
      const merged = new Uint8Array(total);
      let offset = 0;
      for (const c of chunks) {
        merged.set(c, offset);
        offset += c.byteLength;
      }
      files.set(key, merged);
      return total;
    },
    async writeBytes(key, data) {
      files.set(key, new Uint8Array(data));
    },
    async getFile(key) {
      const val = files.get(key);
      if (!val) return null;
      const copy = new Uint8Array(val.byteLength);
      copy.set(val);
      return new Blob([copy.buffer]);
    },
    async exists(key) {
      return files.has(key);
    },
    async getSize(key) {
      return files.get(key)?.byteLength ?? 0;
    },
    async deleteFile(key) {
      files.delete(key);
    },
    async listKeys() {
      return Array.from(files.keys());
    },
  };
}

const nodeCompute: HeavyComputeAdapter = {
  async sha256Hex(input) {
    const bytes = typeof input === 'string' ? new TextEncoder().encode(input) : input;
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    const digest = await globalThis.crypto.subtle.digest('SHA-256', copy.buffer);
    return Array.from(new Uint8Array(digest))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
  },
  async gzipCompress(data) {
    return new Uint8Array(gzipSync(data));
  },
  async gzipDecompress(data) {
    return new Uint8Array(gunzipSync(data));
  },
};

function makeBook(overrides: Partial<BookMetadata> = {}): BookMetadata {
  return {
    pathHash: 'book-hash-1',
    relativePath: 'local/Dune.fb2',
    fileName: 'Dune.fb2',
    format: 'fb2',
    title: 'Dune',
    authors: ['Frank Herbert'],
    genres: ['sci-fi'],
    chapterCount: 4,
    totalChars: 12000,
    fileSize: 2048,
    parserVersion: 1,
    isPinned: false,
    lastOpenedAt: 5000,
    addedAt: 1000,
    toc: [],
    ...overrides,
  };
}

describe('Phase 4.2b Recent-First Library, Drawer, Context Menu & Cloud Browser', () => {
  let host: HTMLDivElement;
  it('opens and removes exact copies from a shared offline folder', async () => {
    const originalStore = getPlatform().fileStore;
    const store = createMemoryFileStore();
    setPlatformFileStore(store);
    try {
      for (const hash of ['one', 'two']) {
        await store.writeBytes(hash, new Uint8Array([1]));
        await putBookMetadata(
          makeBook({
            pathHash: hash,
            opfsKey: hash,
            sourceId: 'webdav:' + hash,
            sourceUri: 'user~server.example@webdav:/Series/Dune.fb2',
            relativePath: 'cloud/webdav:' + hash + '/Series/Dune.fb2',
          })
        );
      }
      await putBookMetadata(
        makeBook({ pathHash: 'missing', opfsKey: 'missing', title: 'Missing' })
      );
      render(h(LibraryView, {}), host);
      const click = async (selector: string) => {
        const button = await vi.waitFor(() => {
          const element = host.querySelector<HTMLButtonElement>(selector);
          expect(element).not.toBeNull();
          return element!;
        });
        button.click();
      };
      await click('[data-testid="cached-view-toggle"]');
      expect(host.querySelector('[data-testid="cached-file-missing"]')).toBeNull();
      await click('[data-testid="cached-folder"]');
      await vi.waitFor(() => {
        expect(host.querySelector('[data-testid="cached-file-one"]')?.textContent).toContain(
          'WebDAV (1)'
        );
        expect(host.querySelector('[data-testid="cached-file-two"]')?.textContent).toContain(
          'WebDAV (2)'
        );
      });
      expect(host.textContent).not.toContain('server.example');
      expect(host.querySelector('[data-testid="cached-file-one"]')?.textContent).toContain(
        'Dune.fb2'
      );
      await click('[data-testid="cached-file-one"] .recent-book-open');
      expect(window.location.hash).toBe('#/reader/one');
      window.location.hash = '#/library/cache?path=Series';
      window.dispatchEvent(new HashChangeEvent('hashchange'));
      await click('[data-testid="cached-file-one"] [aria-haspopup="dialog"]');
      await click('[data-testid="ctx-remove-cache"]');
      await confirmAction();
      await vi.waitFor(() =>
        expect(host.querySelector('[data-testid="cached-file-one"]')).toBeNull()
      );
      expect(host.querySelector('[data-testid="cached-file-two"]')).not.toBeNull();
      expect(await store.exists('one')).toBe(false);
      expect(await store.exists('two')).toBe(true);
    } finally {
      setPlatformFileStore(originalStore);
    }
  });
  const confirmAction = async () => {
    const confirm = await vi.waitFor(() => {
      const button = host.querySelector<HTMLButtonElement>(
        '[data-testid="confirm-dialog-confirm"]'
      );
      expect(button).not.toBeNull();
      return button!;
    });
    confirm.click();
  };

  beforeEach(async () => {
    window.localStorage.clear();
    window.sessionStorage.clear();
    resetSavedCloudViewModeForTests();
    await clearFolioDBDataForTests();
    resetFolioDBForTests();
    resetConnectionStoreForTests();
    resetCloudSyncEngineForTests();
    await clearPersistedSyncCache();
    await clearSyncQueue();
    window.location.hash = '#/library';
    host = document.createElement('div');
    document.body.appendChild(host);
  });

  afterEach(() => {
    render(null, host);
    host.remove();
    resetCloudSyncEngineForTests();
    resetConnectionStoreForTests();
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

    // Refresh after reads in both groups. Each moves inside its own section.
    await putBookState({ pathHash: 'ordinary-0', updatedAt: 200, percent: 5 });
    await putBookState({ pathHash: 'pin-older', updatedAt: 300, percent: 8 });
    render(null, host);
    await renderLibrary();
    expect(rows().slice(0, 4)).toEqual([
      'book-row-pin-older',
      'book-row-pin-newer',
      'book-row-ordinary-0',
      'book-row-ordinary-40',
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
      'book-row-pin-older',
      'book-row-ordinary-0',
      'book-row-ordinary-40',
    ]);
  });

  it.each([
    { savedLabel: 'old-account', sourceId: 'webdav:default', configuredUsers: ['new-account'] },
    {
      savedLabel: 'old-account~old-server.example',
      sourceId: 'webdav:default',
      configuredUsers: ['old-account'],
    },
    { savedLabel: 'old-account', sourceId: 'webdav:default', configuredUsers: ['OLD-ACCOUNT'] },
    { savedLabel: undefined, sourceId: 'webdav:default', configuredUsers: ['old-account'] },
    {
      savedLabel: 'old-account',
      sourceId: undefined,
      configuredUsers: ['old-account', 'old-account'],
    },
  ])(
    'asks before opening an uncached book on an uncertain WebDAV account (%o)',
    async ({ savedLabel, sourceId, configuredUsers }) => {
      const store = getConnectionStore();
      const probes = configuredUsers.map((username, index) => {
        const connection = store.upsertWebDavConnection({
          sourceId: index === 0 ? 'webdav:default' : 'webdav:other',
          baseUrl: `https://nas-${index}.example/dav`,
          displayName: 'Books (old-account)',
          auth: { type: 'basic', username, password: 'test' },
        });
        return vi
          .spyOn(store.getBookSourceProvider(connection.sourceId)!, 'getFileMeta')
          .mockResolvedValue(null);
      });
      const authority = savedLabel ? `${savedLabel}@webdav` : 'webdav';
      await putPersistedProgressIndex([
        {
          bookId: 'dav-book',
          contentHash: 'dav-book-hash',
          fileName: 'Dune.fb2',
          pathSuffix: 'Books/Dune.fb2',
          sourceUri: `${authority}:/Books/Dune.fb2`,
          sourceId,
          p: 35,
          t: 2000,
        },
      ]);
      render(h(LibraryView, {}), host);
      const row = () => host.querySelector<HTMLElement>('[data-testid="book-row-cloud:dav-book"]');
      await vi.waitFor(() => expect(row()).not.toBeNull());
      row()!.click();
      await vi.waitFor(() =>
        expect(host.querySelector('[data-testid="uncached-book-prompt-modal"]')).not.toBeNull()
      );
      for (const probe of probes) expect(probe).not.toHaveBeenCalled();
    }
  );

  it.each(['dropbox', 'onedrive'] as const)(
    'does not use a reused %s slot or display name to open history',
    async (providerType) => {
      const store = getConnectionStore();
      const sourceId = providerType + ':default';
      const probe = vi.fn();
      const other: BookSourceProvider = {
        sourceId,
        providerType,
        displayName: 'old-user',
        getAccountLabel: () => 'new-user',
        isAuthenticated: async () => true,
        authenticate: vi.fn(),
        logout: vi.fn(),
        listDirectory: vi.fn(),
        getFileMeta: probe,
        downloadFileStream: vi.fn(),
      };
      vi.spyOn(store, 'getBookSourceProviders').mockReturnValue([other]);
      await putPersistedProgressIndex([
        {
          bookId: 'previous',
          contentHash: 'previous-hash',
          fileName: 'Story.fb2',
          pathSuffix: 'Story.fb2',
          sourceId,
          sourceUri: `old-user@${providerType}:/Story.fb2`,
          p: 12,
          t: 5000,
        },
      ]);
      render(h(LibraryView, {}), host);
      const row = () => host.querySelector<HTMLElement>('[data-testid="book-row-cloud:previous"]');
      await vi.waitFor(() => expect(row()).not.toBeNull());
      row()!.click();
      await vi.waitFor(() =>
        expect(host.querySelector('[data-testid="uncached-book-prompt-modal"]')).not.toBeNull()
      );
      expect(probe).not.toHaveBeenCalled();
    }
  );

  it('opens a cached WebDAV book locally after the saved connection changes user', async () => {
    const store = getConnectionStore();
    const sourceId = 'webdav:default';
    store.upsertWebDavConnection({
      sourceId,
      baseUrl: 'https://nas.example/dav',
      auth: { type: 'basic', username: 'new-account', password: 'test' },
    });
    const probe = vi
      .spyOn(store.getBookSourceProvider(sourceId)!, 'getFileMeta')
      .mockResolvedValue(null);
    await putBookMetadata(
      makeBook({
        pathHash: 'cached-dav',
        sourceId,
        sourceUri: 'old-account@webdav:/Dune.fb2',
        relativePath: 'cloud/webdav:default/Dune.fb2',
        opfsKey: 'books/Dune.fb2',
      })
    );
    render(h(LibraryView, {}), host);
    const row = () => host.querySelector<HTMLElement>('[data-testid="book-row-cached-dav"]');
    await vi.waitFor(() => expect(row()).not.toBeNull());
    row()!.click();
    await vi.waitFor(() => expect(window.location.hash).toBe('#/reader/cached-dav'));
    expect(probe).not.toHaveBeenCalled();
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

    const mockSyncProvider: SyncProvider = {
      providerType: 'dropbox',
      displayName: 'Mock Sync',
      async isAuthenticated() {
        return true;
      },
      async authenticate() {},
      async logout() {},
      async readSyncFile(p) {
        return syncFiles.get(p) ?? null;
      },
      async writeSyncFile(p, d) {
        syncFiles.set(p, new Uint8Array(d));
      },
      async deleteSyncFile(p) {
        syncFiles.delete(p);
      },
    };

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

    // Slim cache bar + Recent Books header + both local cached and cloud-only rows present
    expect(
      host.querySelector('[data-testid="book-row-local-dune"] [data-testid="book-status-cached"]')
    ).not.toBeNull();
    expect(
      host.querySelector(
        '[data-testid="book-row-cloud:bk_cloud_only"] [data-testid="book-status-cloud"]'
      )
    ).not.toBeNull();

    // Cached row shows Cached badge AND source icon; uncached EPUB placeholder shows 'EPUB'
    expect(
      host.querySelector(
        '[data-testid="book-row-local-dune"] [data-testid="book-status-source"][data-source-type="local"]'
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
    await confirmAction();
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
    (host.querySelector('[data-testid="context-btn-tap-open-book"]') as HTMLButtonElement).click();
    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="ctx-remove-history"]')).not.toBeNull();
    });
    (host.querySelector('[data-testid="ctx-remove-history"]') as HTMLButtonElement).click();
    await vi.waitFor(() =>
      expect(document.activeElement?.getAttribute('data-testid')).toBe('confirm-dialog-cancel')
    );
    expect(host.querySelector('.confirm-dialog-message')?.textContent).toContain('Solaris');
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    await vi.waitFor(() => expect(host.querySelector('[data-testid="confirm-dialog"]')).toBeNull());
    expect((await getBookState('tap-open-book'))?.percent).toBe(15);
    host.querySelector<HTMLButtonElement>('[data-testid="context-btn-tap-open-book"]')!.click();
    await vi.waitFor(() =>
      expect(host.querySelector('[data-testid="ctx-remove-history"]')).not.toBeNull()
    );
    host.querySelector<HTMLButtonElement>('[data-testid="ctx-remove-history"]')!.click();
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
    host.querySelector<HTMLButtonElement>('[data-testid="context-btn-tap-open-book"]')!.click();
    await vi.waitFor(() =>
      expect(host.querySelector('[data-testid="ctx-remove-history"]')).not.toBeNull()
    );
    host.querySelector<HTMLButtonElement>('[data-testid="ctx-remove-history"]')!.click();
    await confirmAction();
    await vi.waitFor(async () => {
      expect(await getBookMetadata('tap-open-book')).toBeUndefined();
      expect(await getBookState('tap-open-book')).toBeUndefined();
    });
  });

  it.each(['cache', 'history'])(
    'merges duplicate rows and handles unpin and removal from %s across copies',
    async (action) => {
      const contentHash = 'a'.repeat(64);
      await putBookMetadata(
        makeBook({
          pathHash: 'same-webdav',
          relativePath: 'Books/Same.epub',
          fileName: 'Same.epub',
          format: 'epub',
          title: 'Same Book',
          contentHash,
          sourceId: 'webdav:nas',
          sourceUri: 'user@webdav:/Books/Same.epub',
          isPinned: true,
          lastOpenedAt: 8000,
        })
      );
      await putBookState({ pathHash: 'same-webdav', updatedAt: 8000, percent: 50 });
      await putBookMetadata(
        makeBook({
          pathHash: 'same-onedrive',
          relativePath: 'Books/Same.epub',
          fileName: 'Same.epub',
          format: 'epub',
          title: 'Same Book',
          contentHash,
          sourceId: 'onedrive:personal',
          sourceUri: 'acct@onedrive:/Books/Same.epub',
          lastOpenedAt: 9000,
        })
      );
      await putBookState({ pathHash: 'same-onedrive', updatedAt: 9000, percent: 90.1 });

      render(h(LibraryView, {}), host);
      await vi.waitFor(() => {
        expect(host.querySelector('[data-testid="book-row-same-onedrive"]')).not.toBeNull();
      });
      expect(host.querySelector('[data-testid="book-row-same-webdav"]')).toBeNull();
      expect(host.querySelectorAll('[data-testid^="book-row-"]')).toHaveLength(1);
      expect(host.textContent).toContain('90.1%');
      host.querySelector<HTMLButtonElement>('[data-testid="context-btn-same-onedrive"]')!.click();
      const pin = await vi.waitFor(() => {
        const button = host.querySelector<HTMLButtonElement>('[data-testid="ctx-toggle-pin"]');
        expect(button?.textContent).toContain('Unpin');
        return button!;
      });
      pin.click();
      await vi.waitFor(() => expect(host.querySelector('.badge-pinned')).toBeNull());
      expect((await getBookMetadata('same-webdav'))?.isPinned).toBe(false);
      expect((await getBookMetadata('same-onedrive'))?.isPinned).toBe(false);
      host.querySelector<HTMLButtonElement>('[data-testid="context-btn-same-onedrive"]')!.click();
      const remove = await vi.waitFor(() => {
        const button = host.querySelector<HTMLButtonElement>(
          `[data-testid="ctx-remove-${action}"]`
        );
        expect(button).not.toBeNull();
        return button!;
      });
      remove.click();
      await confirmAction();
      await vi.waitFor(async () => {
        for (const key of ['same-onedrive', 'same-webdav']) {
          expect(await getBookMetadata(key)).toBeUndefined();
          expect(Boolean(await getBookState(key))).toBe(action === 'cache');
        }
      });
    }
  );

  it('merges different editions of one canonical cloud path across legacy and host-qualified WebDAV labels', async () => {
    await putBookMetadata(
      makeBook({
        pathHash: 'dup-legacy',
        relativePath: 'cloud/webdav:nas/Books/Same.zip::member.fb2',
        fileName: 'member.fb2',
        archiveInnerPath: 'member.fb2',
        title: 'Same Book',
        contentHash: 'a'.repeat(64),
        syncBookId: 'bk-legacy',
        sourceId: 'webdav:nas',
        sourceUri: 'user@webdav:/Books/Same.zip::member.fb2',
        isPinned: true,
        lastOpenedAt: 8000,
      })
    );
    await putBookState({ pathHash: 'dup-legacy', updatedAt: 8000, percent: 50 });
    await putBookMetadata(
      makeBook({
        pathHash: 'dup-host',
        relativePath: 'cloud/webdav:nas@user~nas.example/Books/Same.zip::member.fb2',
        fileName: 'member.fb2',
        archiveInnerPath: 'member.fb2',
        title: 'Same Book',
        contentHash: 'b'.repeat(64),
        syncBookId: 'bk-host',
        sourceId: 'webdav:nas',
        sourceUri: 'user~nas.example@webdav:/Books/Same.zip::member.fb2',
        lastOpenedAt: 9000,
      })
    );
    await putBookState({ pathHash: 'dup-host', updatedAt: 9000, percent: 90.1 });

    render(h(LibraryView, {}), host);
    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="book-row-dup-host"]')).not.toBeNull();
    });
    expect(host.querySelector('[data-testid="book-row-dup-legacy"]')).toBeNull();
    expect(host.querySelectorAll('[data-testid^="book-row-"]')).toHaveLength(1);
    expect(host.textContent).toContain('90.1%');
    // Pinned flag is kept from any copy in the group.
    expect(host.querySelector('[data-testid="book-row-dup-host"] .badge-pinned')?.textContent).toBe(
      'Pinned'
    );
  });

  it('keeps different WebDAV hosts separate even with an ambiguous legacy login', async () => {
    const copies = [
      { id: 'legacy', label: 'user', hash: 'a' },
      { id: 'first-host', label: 'user~first.example', hash: 'b' },
      { id: 'second-host', label: 'user~second.example', hash: 'c' },
    ];
    for (const { id, label, hash } of copies) {
      await putBookMetadata(
        makeBook({
          pathHash: id,
          relativePath: 'cloud/webdav:nas/Books/Same.fb2',
          fileName: 'Same.fb2',
          contentHash: hash.repeat(64),
          syncBookId: id,
          sourceId: 'webdav:nas',
          sourceUri: `${label}@webdav:/Books/Same.fb2`,
        })
      );
    }
    await putPersistedProgressIndex(
      copies.map(({ id, label, hash }) => ({
        bookId: id,
        contentHash: hash.repeat(64),
        fileName: 'Same.fb2',
        pathSuffix: 'Books/Same.fb2',
        sourceUri: `${label}@webdav:/Books/Same.fb2`,
        p: 0,
        t: 1,
      }))
    );

    render(h(LibraryView, {}), host);
    await vi.waitFor(() =>
      expect(host.querySelectorAll('[data-testid^="book-row-"]')).toHaveLength(3)
    );
    host.querySelector<HTMLButtonElement>('[data-testid="context-btn-first-host"]')!.click();
    (
      await vi.waitFor(() => {
        const button = host.querySelector<HTMLButtonElement>('[data-testid="ctx-remove-history"]');
        expect(button).not.toBeNull();
        return button!;
      })
    ).click();
    await confirmAction();
    await vi.waitFor(async () => {
      expect(await getBookMetadata('first-host')).toBeUndefined();
      expect(await getBookMetadata('legacy')).toBeDefined();
      expect(await getBookMetadata('second-host')).toBeDefined();
      expect((await getPersistedProgressIndex()).map((entry) => entry.bookId)).toEqual([
        'legacy',
        'second-host',
      ]);
    });
  });

  it('keeps different ZIP members separate even when older metadata shares the container hash and ID', async () => {
    const sourceUri = 'user~nas.example@webdav:/Books/Collection.zip';
    const sharedHash = 'a'.repeat(64);
    for (const id of ['first', 'second']) {
      await putBookMetadata(
        makeBook({
          pathHash: id,
          relativePath: `cloud/webdav:nas/Books/Collection.zip::${id}.fb2`,
          archiveInnerPath: `${id}.fb2`,
          fileName: `${id}.fb2`,
          contentHash: sharedHash,
          syncBookId: 'shared',
          sourceId: 'webdav:nas',
          sourceUri,
        })
      );
    }
    await putPersistedProgressIndex([
      {
        bookId: 'shared',
        contentHash: sharedHash,
        fileName: 'second.fb2',
        pathSuffix: 'Books/Collection.zip::second.fb2',
        sourceUri,
        p: 0,
        t: 1,
      },
    ]);

    render(h(LibraryView, {}), host);
    await vi.waitFor(() =>
      expect(host.querySelectorAll('[data-testid^="book-row-"]')).toHaveLength(2)
    );
    host.querySelector<HTMLButtonElement>('[data-testid="context-btn-first"]')!.click();
    (
      await vi.waitFor(() => {
        const button = host.querySelector<HTMLButtonElement>('[data-testid="ctx-remove-history"]');
        expect(button).not.toBeNull();
        return button!;
      })
    ).click();
    await confirmAction();
    await vi.waitFor(async () => {
      expect(await getBookMetadata('first')).toBeUndefined();
      expect(await getBookMetadata('second')).toBeDefined();
      expect((await getPersistedProgressIndex()).map((entry) => entry.bookId)).toEqual(['shared']);
      expect(host.querySelectorAll('[data-testid^="book-row-"]')).toHaveLength(1);
    });
  });

  it.each([false, true])(
    'shows the latest edition size despite a newer read of the old copy (both in index: %s)',
    async (bothInIndex) => {
      await putBookMetadata(
        makeBook({
          pathHash: 'dup-legacy',
          relativePath: 'cloud/webdav:nas/Books/Same.zip::member.fb2',
          fileName: 'member.fb2',
          archiveInnerPath: 'member.fb2',
          title: 'Same Book',
          fileSize: 213700,
          contentHash: 'a'.repeat(64),
          syncBookId: 'bk-legacy',
          sourceId: 'webdav:nas',
          sourceUri: 'user@webdav:/Books/Same.zip::member.fb2',
          lastOpenedAt: 9500,
          totalChars: 1000,
        })
      );
      await putBookState({
        pathHash: 'dup-legacy',
        updatedAt: 9500,
        percent: 99.8,
        anchor: {
          chapterId: 'old-chapter',
          chapterIndex: 0,
          blockIndex: 0,
          charOffset: 12,
          contextBefore: 'The book has ',
          contextAfter: 'a recognizable passage.',
          updatedAt: 9500,
          globalPercent: 99.8,
        },
      });
      await putBookMetadata(
        makeBook({
          pathHash: 'dup-host',
          relativePath: 'cloud/webdav:nas@user~nas.example/Books/Same.zip::member.fb2',
          fileName: 'member.fb2',
          archiveInnerPath: 'member.fb2',
          title: 'Same Book',
          fileSize: 226300,
          contentHash: 'b'.repeat(64),
          syncBookId: 'bk-host',
          sourceId: 'webdav:nas',
          sourceUri: 'user~nas.example@webdav:/Books/Same.zip::member.fb2',
          lastOpenedAt: 8000,
          totalChars: 2000,
          chapterIds: ['renamed-chapter'],
        })
      );
      await putChaptersBatch([
        {
          pathHash: 'dup-host',
          chapterIndex: 0,
          chapterId: 'renamed-chapter',
          title: 'Renamed chapter',
          html: '<p data-block="0">The book has a recognizable passage.</p>',
          charCount: 36,
          cumulativeCharOffset: 0,
          blockCount: 1,
        },
      ]);
      await putBookState({ pathHash: 'dup-host', updatedAt: 8000, percent: 99.8 });
      const entries: ProgressIndexEntry[] = [
        {
          bookId: 'bk-host',
          contentHash: 'b'.repeat(64),
          fileName: 'member.fb2',
          pathSuffix: 'Books/Same.zip::member.fb2',
          archiveInnerPath: 'member.fb2',
          sourceUri: 'user~nas.example@webdav:/Books/Same.zip::member.fb2',
          title: 'Same Book',
          author: 'Frank Herbert',
          fileSize: 226300,
          p: 99.8,
          t: 9000,
        },
      ];
      if (bothInIndex)
        entries.push({
          ...entries[0]!,
          bookId: 'bk-legacy',
          contentHash: 'a'.repeat(64),
          sourceUri: 'user@webdav:/Books/Same.zip::member.fb2',
          fileSize: 213700,
          t: 7500,
        });
      await putPersistedProgressIndex(entries);

      render(h(LibraryView, {}), host);
      await vi.waitFor(() => {
        expect(host.querySelector('[data-testid="book-row-dup-host"]')).not.toBeNull();
      });
      expect(host.querySelector('[data-testid="book-row-dup-legacy"]')).toBeNull();
      expect(host.querySelectorAll('[data-testid^="book-row-"]')).toHaveLength(1);
      expect(host.textContent).toContain('221.0 KB');
      expect(host.textContent).not.toContain('208.7 KB');
    }
  );

  it('opens Library Side Drawer with Open from file/cloud, ZIP codepage, and capability badges', async () => {
    const store = getConnectionStore();
    store.upsertDropboxConnection({
      sourceId: 'dropbox:default',
      displayName: 'Personal Dropbox',
      appKey: 'public-key-123',
      booksSubfolder: '',
    });

    render(h(LibraryView, {}), host);
    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="library-menu-btn"]')).not.toBeNull();
    });

    (host.querySelector('[data-testid="library-menu-btn"]') as HTMLButtonElement).click();
    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="library-side-drawer"]')).not.toBeNull();
    });

    const drawer = host.querySelector('[data-testid="library-side-drawer"]');
    expect(drawer).not.toBeNull();
    expect(drawer?.querySelector('[data-testid="drawer-open-file"]')).not.toBeNull();
    expect(drawer?.querySelector('[data-testid="drawer-open-cloud"]')).not.toBeNull();
    expect(drawer?.querySelector('[data-testid="drawer-zip-codepage"]')).not.toBeNull();
    const connBtn = drawer?.querySelector(
      '[data-testid="drawer-open-connections"]'
    ) as HTMLButtonElement;
    expect(connBtn).not.toBeNull();
    expect(drawer?.querySelector('[data-testid="provider-capabilities-list"]')).toBeNull();

    // Clicking Cloud Connections opens scalable modal with Active Sync, connected card, and "+ Add connection" flow
    connBtn.click();
    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="cloud-connections-modal"]')).not.toBeNull();
    });
    const modal = host.querySelector('[data-testid="cloud-connections-modal"]');
    expect(modal).not.toBeNull();
    expect(modal?.textContent).toContain('Books + Sync');
    expect(modal?.querySelector('[data-testid="add-connection-btn"]')).not.toBeNull();
    expect(modal?.querySelector('[data-testid="provider-capabilities-list"]')).toBeNull();
  });

  it('CloudBrowserView uses local SWR directory cache, evicts 404 prefixes, supports fallback/native search, and persists Explorer view modes & sorting', async () => {
    await putCachedDirectoryListing('webdav:nas', '', [
      { id: 'f1', name: 'SciFi', relativePath: 'SciFi', isFolder: true, size: 0, mtime: 1000 },
      {
        id: 'b-stale',
        name: 'StaleCached.epub',
        relativePath: 'StaleCached.epub',
        isFolder: false,
        size: 10_000,
        mtime: 1500,
      },
    ]);
    await putCachedDirectoryListing('webdav:nas', 'SciFi', [
      {
        id: 'f-nested',
        name: 'OldSub',
        relativePath: 'SciFi/OldSub',
        isFolder: true,
        size: 0,
        mtime: 900,
      },
      {
        id: 'b-sub',
        name: 'Hyperion.epub',
        relativePath: 'SciFi/Hyperion.epub',
        isFolder: false,
        size: 50_000,
        mtime: 4000,
        providerHash: 'dbx-provider-hash-match',
      },
    ]);
    await putCachedDirectoryListing('webdav:nas', 'SciFi/OldSub', [
      {
        id: 'b-sub2',
        name: 'Endymion.fb2',
        relativePath: 'SciFi/OldSub/Endymion.fb2',
        isFolder: false,
        size: 25_000,
        mtime: 3000,
      },
    ]);

    const progressIndex: ProgressIndexEntry[] = [
      {
        bookId: 'bk_sw',
        contentHash: 'content-sw',
        pathSuffix: 'scifi/hyperion.epub',
        fileName: 'hyperion.epub',
        providerHashes: { 'webdav:nas': 'dbx-provider-hash-match' },
        title: 'Hyperion',
        p: 48.2,
        t: 5000,
      },
    ];

    let releaseRootFetch!: () => void;
    const rootGate = new Promise<void>((r) => {
      releaseRootFetch = r;
    });

    const listSpy = vi.fn<BookSourceProvider['listDirectory']>(async (relPath) => {
      if (relPath === '') {
        await rootGate;
        return [
          { id: 'f1', name: 'SciFi', relativePath: 'SciFi', isFolder: true, size: 0, mtime: 1000 },
          {
            id: 'f2',
            name: 'Archive',
            relativePath: 'Archive',
            isFolder: true,
            size: 0,
            mtime: 2000,
          },
          {
            id: 'b-fresh-a',
            name: 'Alpha.fb2',
            relativePath: 'Alpha.fb2',
            isFolder: false,
            size: 120_000,
            mtime: 2000,
          },
          {
            id: 'b-fresh-z',
            name: 'Zeta.epub',
            relativePath: 'Zeta.epub',
            isFolder: false,
            size: 30_000,
            mtime: 8000,
          },
          {
            id: 'b-ignored',
            name: 'cover.jpg',
            relativePath: 'cover.jpg',
            isFolder: false,
            size: 500,
            mtime: 1000,
          },
        ];
      }
      if (relPath === 'SciFi') {
        throw new CloudStorageError({
          code: 'NOT_FOUND',
          providerType: 'webdav',
          status: 404,
        });
      }
      return [];
    });

    const sourceProvider: BookSourceProvider = {
      sourceId: 'webdav:nas',
      providerType: 'webdav',
      displayName: 'Home NAS',
      async isAuthenticated() {
        return true;
      },
      async authenticate() {},
      async logout() {},
      listDirectory: listSpy,
      async getFileMeta() {
        return null;
      },
      async downloadFileStream() {
        throw new Error('Should not download during folder browse');
      },
    };

    const openedEntries: CloudFileEntry[] = [];
    render(
      h(CloudBrowserView, {
        sourceProvider,
        cachedBooks: [],
        progressIndex,
        busy: false,
        onBack: () => {},
        onOpenCloudBook: (entry) => openedEntries.push(entry),
        onCacheOrPinCloudBook: () => {},
      }),
      host
    );

    // 1. Immediately renders stale cache alongside non-blocking "Updating..." indicator
    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="cloud-updating-indicator"]')).not.toBeNull();
      expect(host.querySelector('[data-testid="cloud-file-StaleCached.epub"]')).not.toBeNull();
    });

    // 2. Live response updates UI and IndexedDB cache cleanly
    releaseRootFetch();
    await vi.waitFor(async () => {
      expect(host.querySelector('[data-testid="cloud-updating-indicator"]')).toBeNull();
      expect(host.querySelector('[data-testid="cloud-file-Alpha.fb2"]')).not.toBeNull();
      expect(
        (await getCachedDirectoryListing('webdav:nas', ''))?.entries.map((e) => e.name)
      ).toContain('Alpha.fb2');
    });
    expect(host.querySelector('[data-testid="cloud-file-StaleCached.epub"]')).toBeNull();
    expect(host.querySelector('[data-testid="cloud-file-Zeta.epub"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="cloud-file-cover.jpg"]')).toBeNull();

    // 3. Fallback search across current folder + locally cached subfolders (including Hyperion with relativePath & %)
    const searchInput = host.querySelector(
      '[data-testid="cloud-search-input"]'
    ) as HTMLInputElement;
    searchInput.value = 'hyper';
    searchInput.dispatchEvent(new Event('input', { bubbles: true }));
    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="cloud-file-Hyperion.epub"]')).not.toBeNull();
      expect(host.querySelector('[data-testid="cloud-progress-Hyperion.epub"]')?.textContent).toBe(
        '48.2%'
      );
    });
    const hyperRow = host.querySelector('[data-testid="cloud-file-Hyperion.epub"]') as HTMLElement;
    expect(hyperRow.textContent).toContain('SciFi/Hyperion.epub');

    // Clear search
    (host.querySelector('[data-testid="cloud-search-clear-btn"]') as HTMLButtonElement).click();
    await vi.waitFor(() => {
      expect(searchInput.value).toBe('');
      expect(host.querySelector('[data-testid="cloud-file-Alpha.fb2"]')).not.toBeNull();
    });

    // 4. Explorer View Mode switching + persistence (all 7 Explorer view modes + legacy 'icons' migration)
    const origLocalStorage = window.localStorage;
    Object.defineProperty(window, 'localStorage', {
      value: createMemoryKV({ 'folio-reader-cloud-view-mode-v1': 'icons' }),
      configurable: true,
    });
    try {
      expect(readSavedCloudViewMode()).toBe('large');
    } finally {
      Object.defineProperty(window, 'localStorage', {
        value: origLocalStorage,
        configurable: true,
      });
    }

    const viewSelect = host.querySelector(
      '[data-testid="cloud-view-mode-select"]'
    ) as HTMLSelectElement;
    for (const mode of [
      'xlarge',
      'large',
      'medium',
      'small',
      'list',
      'details',
      'tiles',
    ] as const) {
      viewSelect.value = mode;
      viewSelect.dispatchEvent(new Event('change', { bubbles: true }));
      await vi.waitFor(() => {
        expect(
          host.querySelector('[data-testid="cloud-entries-list"]')?.getAttribute('data-view-mode')
        ).toBe(mode);
        expect(readSavedCloudViewMode()).toBe(mode);
      });
    }

    // Clearer "Refresh folder" button label & tooltip
    const refreshBtn = host.querySelector('[data-testid="cloud-refresh-btn"]') as HTMLButtonElement;
    expect(refreshBtn.textContent).toContain('Refresh folder');
    expect(refreshBtn.getAttribute('title')).toBe('Reload current folder from server');

    // Details mode renders table headers + rows
    viewSelect.value = 'details';
    viewSelect.dispatchEvent(new Event('change', { bubbles: true }));
    await vi.waitFor(() => {
      expect(host.querySelector('table.cloud-details-table')).not.toBeNull();
    });

    // 5. Sorting keeps folders before files across Name / Size / Modified Date & dir toggle
    const readOrder = () =>
      Array.from(host.querySelectorAll('[data-testid="cloud-entries-list"] tbody tr')).map((el) =>
        el.getAttribute('data-testid')
      );

    // Default Name ASC -> folders Archive, SciFi then files Alpha.fb2, Zeta.epub
    expect(readOrder()).toEqual([
      'cloud-folder-Archive',
      'cloud-folder-SciFi',
      'cloud-file-Alpha.fb2',
      'cloud-file-Zeta.epub',
    ]);

    const sortField = host.querySelector(
      '[data-testid="cloud-sort-field-select"]'
    ) as HTMLSelectElement;
    const sortDirBtn = host.querySelector(
      '[data-testid="cloud-sort-dir-btn"]'
    ) as HTMLButtonElement;

    // Sort by Size DESC -> folders still first, then Alpha.fb2 (120k) before Zeta.epub (30k)
    sortField.value = 'size';
    sortField.dispatchEvent(new Event('change', { bubbles: true }));
    await vi.waitFor(() => {
      expect(readOrder()).toEqual([
        'cloud-folder-Archive',
        'cloud-folder-SciFi',
        'cloud-file-Alpha.fb2',
        'cloud-file-Zeta.epub',
      ]);
      expect(readSavedCloudSort()).toEqual({ field: 'size', dir: 'desc', foldersFirst: true });
    });

    // Toggle to Size ASC -> folders still first, then Zeta.epub (30k) before Alpha.fb2 (120k)
    sortDirBtn.click();
    await vi.waitFor(() => {
      expect(readOrder()).toEqual([
        'cloud-folder-Archive',
        'cloud-folder-SciFi',
        'cloud-file-Zeta.epub',
        'cloud-file-Alpha.fb2',
      ]);
      expect(readSavedCloudSort()).toEqual({ field: 'size', dir: 'asc', foldersFirst: true });
    });

    // Unchecking Folders first mixes folders and files together by Name ASC and persists
    sortField.value = 'name';
    sortField.dispatchEvent(new Event('change', { bubbles: true }));
    const foldersFirstCb = host.querySelector(
      '[data-testid="cloud-folders-first-checkbox"]'
    ) as HTMLInputElement;
    await vi.waitFor(() => {
      expect(foldersFirstCb.checked).toBe(true);
    });
    foldersFirstCb.checked = false;
    foldersFirstCb.dispatchEvent(new Event('change', { bubbles: true }));
    await vi.waitFor(() => {
      expect(readOrder()).toEqual([
        'cloud-file-Alpha.fb2',
        'cloud-folder-Archive',
        'cloud-folder-SciFi',
        'cloud-file-Zeta.epub',
      ]);
      expect(readSavedCloudSort()).toEqual({ field: 'name', dir: 'asc', foldersFirst: false });
    });

    // Restore foldersFirst = true for remaining checks
    foldersFirstCb.checked = true;
    foldersFirstCb.dispatchEvent(new Event('change', { bubbles: true }));
    await vi.waitFor(() => {
      expect(readSavedCloudSort()).toEqual({ field: 'name', dir: 'asc', foldersFirst: true });
    });

    // Sort by Modified Date DESC -> folders (SciFi 1000, Archive 2000 -> Archive first), then files Zeta (8000) before Alpha (2000)
    sortField.value = 'mtime';
    sortField.dispatchEvent(new Event('change', { bubbles: true }));
    await vi.waitFor(() => {
      expect(readOrder()).toEqual([
        'cloud-folder-Archive',
        'cloud-folder-SciFi',
        'cloud-file-Zeta.epub',
        'cloud-file-Alpha.fb2',
      ]);
    });

    // 6. Opening folder that returns 404 NOT_FOUND immediately evicts both 'SciFi' and nested child 'SciFi/OldSub'
    (host.querySelector('[data-testid="cloud-folder-SciFi"]') as HTMLElement).click();
    await vi.waitFor(async () => {
      expect(host.querySelector('[data-testid="cloud-browser-error"]')).not.toBeNull();
      expect(await getCachedDirectoryListing('webdav:nas', 'SciFi')).toBeNull();
      expect(await getCachedDirectoryListing('webdav:nas', 'SciFi/OldSub')).toBeNull();
    });
    expect(await getCachedDirectoryListing('webdav:nas', '')).not.toBeNull();
  });

  it('CloudBrowserView runs debounced native provider searchFiles when implemented and supports account removal cache purge', async () => {
    const searchSpy = vi.fn<NonNullable<BookSourceProvider['searchFiles']>>(async (q) => [
      {
        id: 'id:matched-1',
        name: `Match-${q}.epub`,
        relativePath: `Nested/Match-${q}.epub`,
        isFolder: false,
        size: 7777,
        mtime: 9000,
      },
    ]);

    const kvStore = createMemoryKV();
    const store = new ConnectionStore({
      storage: createMemoryKV(),
      sessionStorage: createMemoryKV(),
      providerFactoryOptions: { tokenStorage: kvStore, pkceStorage: createMemoryKV() },
    });
    store.upsertDropboxConnection({
      sourceId: 'dropbox:acct1',
      displayName: 'Test Dropbox',
      appKey: 'app-key',
      booksSubfolder: '',
    });
    await putCachedDirectoryListing('dropbox:acct1', 'Nested', [
      {
        id: 'c1',
        name: 'CachedSub.fb2',
        relativePath: 'Nested/CachedSub.fb2',
        isFolder: false,
        size: 100,
        mtime: 10,
      },
    ]);

    let initialListed = false;
    const provider: BookSourceProvider = {
      sourceId: 'dropbox:acct1',
      providerType: 'dropbox',
      displayName: 'Test Dropbox',
      async isAuthenticated() {
        return true;
      },
      async authenticate() {},
      async logout() {},
      async listDirectory() {
        initialListed = true;
        return [];
      },
      searchFiles: searchSpy,
      async getFileMeta() {
        return null;
      },
      async downloadFileStream() {
        throw new Error('unused');
      },
    };

    render(
      h(CloudBrowserView, {
        sourceProvider: provider,
        cachedBooks: [],
        progressIndex: [],
        busy: false,
        onBack: () => {},
        onOpenCloudBook: () => {},
        onCacheOrPinCloudBook: () => {},
      }),
      host
    );
    await vi.waitFor(() => {
      expect(initialListed).toBe(true);
      expect(host.querySelector('[data-testid="cloud-updating-indicator"]')).toBeNull();
      expect(host.querySelector('[data-testid="cloud-search-input"]')).not.toBeNull();
    });

    const searchInput = host.querySelector(
      '[data-testid="cloud-search-input"]'
    ) as HTMLInputElement;
    searchInput.value = 'galax';
    searchInput.dispatchEvent(new Event('input', { bubbles: true }));

    // Debounced (~300ms): not yet called immediately
    expect(searchSpy).not.toHaveBeenCalled();
    await vi.waitFor(() => {
      expect(searchSpy).toHaveBeenCalledWith('galax', '');
      expect(host.querySelector('[data-testid="cloud-file-Match-galax.epub"]')).not.toBeNull();
    });

    // Removing the connection purges all locally cached directory listings for that accountId
    await store.removeConnection('dropbox:acct1');
    expect(await getCachedDirectoryListing('dropbox:acct1', 'Nested')).toBeNull();
    expect(await getCachedDirectoryListing('dropbox:acct1', '')).toBeNull();
  });

  it('sortCloudEntries uses Latin-first natural collation and honors foldersFirst toggle', () => {
    const entries: CloudFileEntry[] = [
      {
        id: '1',
        name: 'Александр.fb2',
        relativePath: 'Александр.fb2',
        isFolder: false,
        size: 100,
        mtime: 10,
      },
      { id: '2', name: 'fanfics', relativePath: 'fanfics', isFolder: true, size: 0, mtime: 10 },
      {
        id: '3',
        name: 'Book 10.epub',
        relativePath: 'Book 10.epub',
        isFolder: false,
        size: 100,
        mtime: 10,
      },
      {
        id: '4',
        name: 'Book 2.epub',
        relativePath: 'Book 2.epub',
        isFolder: false,
        size: 100,
        mtime: 10,
      },
      { id: '5', name: 'Raven912', relativePath: 'Raven912', isFolder: true, size: 0, mtime: 10 },
      { id: '6', name: 'Жук.fb2', relativePath: 'Жук.fb2', isFolder: false, size: 100, mtime: 10 },
      {
        id: '7',
        name: 'Ёжик B.fb2',
        relativePath: 'Ёжик B.fb2',
        isFolder: false,
        size: 100,
        mtime: 10,
      },
      {
        id: '8',
        name: 'Ежик A.fb2',
        relativePath: 'Ежик A.fb2',
        isFolder: false,
        size: 100,
        mtime: 10,
      },
    ];

    // Default foldersFirst = true -> folders fanfics, Raven912 first, then Book 2 < Book 10, Latin < Cyrillic, Е/Ё before Ж
    expect(sortCloudEntries(entries, 'name', 'asc', true).map((e) => e.name)).toEqual([
      'fanfics',
      'Raven912',
      'Book 2.epub',
      'Book 10.epub',
      'Александр.fb2',
      'Ежик A.fb2',
      'Ёжик B.fb2',
      'Жук.fb2',
    ]);

    // foldersFirst = false mixes folders & files in natural Latin-first order
    expect(sortCloudEntries(entries, 'name', 'asc', false).map((e) => e.name)).toEqual([
      'Book 2.epub',
      'Book 10.epub',
      'fanfics',
      'Raven912',
      'Александр.fb2',
      'Ежик A.fb2',
      'Ёжик B.fb2',
      'Жук.fb2',
    ]);
  });

  it('CloudBrowserView runs cancellable BFS across uncached/stale subfolders with Stop & Refresh TTL bypass', async () => {
    let releaseDeep!: () => void;
    const deepGate = new Promise<void>((r) => {
      releaseDeep = r;
    });
    let sciFiMtime = 1000;
    const listedPaths: string[] = [];

    const provider: BookSourceProvider = {
      sourceId: 'webdav:bfs-test',
      providerType: 'webdav',
      displayName: 'BFS NAS',
      async isAuthenticated() {
        return true;
      },
      async authenticate() {},
      async logout() {},
      async listDirectory(relPath) {
        listedPaths.push(relPath);
        if (relPath === '') {
          return [
            {
              id: 'f-scifi',
              name: 'SciFi',
              relativePath: 'SciFi',
              isFolder: true,
              size: 0,
              mtime: sciFiMtime,
            },
            {
              id: 'f-deep',
              name: 'Deep',
              relativePath: 'Deep',
              isFolder: true,
              size: 0,
              mtime: 2000,
            },
          ];
        }
        if (relPath === 'SciFi') {
          return [
            {
              id: 'b-dune',
              name: 'Dune.epub',
              relativePath: 'SciFi/Dune.epub',
              isFolder: false,
              size: 5000,
              mtime: 500,
            },
          ];
        }
        if (relPath === 'Deep') {
          await deepGate;
          return [
            {
              id: 'b-deep',
              name: 'Dune Messiah.fb2',
              relativePath: 'Deep/Dune Messiah.fb2',
              isFolder: false,
              size: 4000,
              mtime: 600,
            },
          ];
        }
        return [];
      },
      async getFileMeta() {
        return null;
      },
      async downloadFileStream() {
        throw new Error('unused');
      },
    };

    render(
      h(CloudBrowserView, {
        sourceProvider: provider,
        cachedBooks: [],
        progressIndex: [],
        busy: false,
        onBack: () => {},
        onOpenCloudBook: () => {},
        onCacheOrPinCloudBook: () => {},
      }),
      host
    );
    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="cloud-folder-SciFi"]')).not.toBeNull();
    });

    // Trigger search on provider without searchFiles: after debounce, crawls SciFi + Deep
    const searchInput = host.querySelector(
      '[data-testid="cloud-search-input"]'
    ) as HTMLInputElement;
    searchInput.value = 'dune';
    searchInput.dispatchEvent(new Event('input', { bubbles: true }));
    await vi.waitFor(() => {
      // SciFi finished immediately & streamed live; Deep is still awaiting deepGate -> progress banner + Stop button visible
      expect(host.querySelector('[data-testid="cloud-file-Dune.epub"]')).not.toBeNull();
      expect(host.querySelector('[data-testid="cloud-search-progress"]')).not.toBeNull();
      expect(host.querySelector('[data-testid="cloud-search-stop-btn"]')).not.toBeNull();
    });

    // Release Deep and verify both results appear & dirCache persisted for both subfolders
    releaseDeep();
    await vi.waitFor(async () => {
      expect(host.querySelector('[data-testid="cloud-file-Dune Messiah.fb2"]')).not.toBeNull();
      expect(host.querySelector('[data-testid="cloud-search-progress"]')).toBeNull();
      const cachedSciFi = await getCachedDirectoryListing('webdav:bfs-test', 'SciFi');
      expect(cachedSciFi?.folderMtime).toBe(1000);
      expect(cachedSciFi?.entries.map((e) => e.name)).toContain('Dune.epub');
    });

    // Second search within 5-min TTL with unchanged mtime skips SciFi & Deep network requests completely
    listedPaths.length = 0;
    searchInput.value = 'messiah';
    searchInput.dispatchEvent(new Event('input', { bubbles: true }));
    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="cloud-file-Dune.epub"]')).toBeNull();
      expect(host.querySelector('[data-testid="cloud-file-Dune Messiah.fb2"]')).not.toBeNull();
    });
    expect(listedPaths).toEqual([]);

    // Clicking Refresh folder while searching forces TTL bypass & re-crawls subfolders (catching new parent mtime too)
    sciFiMtime = 9999;
    expect(SEARCH_CACHE_TTL_MS).toBe(5 * 60 * 1000);
    (host.querySelector('[data-testid="cloud-refresh-btn"]') as HTMLButtonElement).click();
    await vi.waitFor(() => {
      expect(listedPaths).toContain('SciFi');
      expect(listedPaths).toContain('Deep');
    });

    // Clicking Stop button aborts an active multi-subfolder crawl cleanly while keeping matches already found
    const nestedListed: string[] = [];
    let releaseSlowSub!: () => void;
    const slowSubGate = new Promise<void>((r) => {
      releaseSlowSub = r;
    });
    const slowProvider: BookSourceProvider = {
      sourceId: 'webdav:abort-test',
      providerType: 'webdav',
      displayName: 'Slow NAS',
      async isAuthenticated() {
        return true;
      },
      async authenticate() {},
      async logout() {},
      async listDirectory(relPath) {
        nestedListed.push(relPath);
        if (relPath === '') {
          return [
            { id: 'f1', name: 'Fast', relativePath: 'Fast', isFolder: true, size: 0, mtime: 10 },
            { id: 'f2', name: 'Slow', relativePath: 'Slow', isFolder: true, size: 0, mtime: 20 },
          ];
        }
        if (relPath === 'Fast') {
          return [
            {
              id: 'b1',
              name: 'Starship.fb2',
              relativePath: 'Fast/Starship.fb2',
              isFolder: false,
              size: 100,
              mtime: 10,
            },
          ];
        }
        if (relPath === 'Slow') {
          await slowSubGate;
          return [
            {
              id: 'f3',
              name: 'NeverReached',
              relativePath: 'Slow/NeverReached',
              isFolder: true,
              size: 0,
              mtime: 30,
            },
            {
              id: 'b2',
              name: 'Starlight.fb2',
              relativePath: 'Slow/Starlight.fb2',
              isFolder: false,
              size: 100,
              mtime: 10,
            },
          ];
        }
        return [];
      },
      async getFileMeta() {
        return null;
      },
      async downloadFileStream() {
        throw new Error('unused');
      },
    };

    render(
      h(CloudBrowserView, {
        sourceProvider: slowProvider,
        cachedBooks: [],
        progressIndex: [],
        busy: false,
        onBack: () => {},
        onOpenCloudBook: () => {},
        onCacheOrPinCloudBook: () => {},
      }),
      host
    );
    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="cloud-folder-Fast"]')).not.toBeNull();
    });

    const abortSearchInput = host.querySelector(
      '[data-testid="cloud-search-input"]'
    ) as HTMLInputElement;
    abortSearchInput.value = 'star';
    abortSearchInput.dispatchEvent(new Event('input', { bubbles: true }));
    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="cloud-file-Starship.fb2"]')).not.toBeNull();
      expect(host.querySelector('[data-testid="cloud-search-stop-btn"]')).not.toBeNull();
    });

    (host.querySelector('[data-testid="cloud-search-stop-btn"]') as HTMLButtonElement).click();
    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="cloud-search-progress"]')).toBeNull();
    });

    releaseSlowSub();
    await vi.waitFor(() => {
      expect(nestedListed).toContain('Slow');
      expect(host.querySelector('[data-testid="cloud-file-Starship.fb2"]')).not.toBeNull();
    });
    expect(nestedListed).not.toContain('Slow/NeverReached');
  });

  it('persists coverThumbnails for evicted books in LibraryView, renders matched thumbs in CloudBrowserView, separates List vs Small Icons, and applies responsive defaults', async () => {
    // 1. Responsive default: details on desktop (>=768), list on mobile (<768) when unset
    const origInnerWidth = window.innerWidth;
    resetSavedCloudViewModeForTests();
    Object.defineProperty(window, 'innerWidth', { value: 1280, configurable: true });
    expect(readSavedCloudViewMode()).toBe('details');

    resetSavedCloudViewModeForTests();
    Object.defineProperty(window, 'innerWidth', { value: 390, configurable: true });
    expect(readSavedCloudViewMode()).toBe('list');
    Object.defineProperty(window, 'innerWidth', { value: origInnerWidth, configurable: true });
    resetSavedCloudViewModeForTests();

    // 2. Evicted book in LibraryView history still renders persisted cover thumbnail & deletes it on Remove from history
    const evictedBookId = 'bk_evicted_cover_book';
    await putPersistedProgressIndex([
      {
        bookId: evictedBookId,
        contentHash: 'hash-evicted',
        pathSuffix: 'books/foundation.fb2',
        fileName: 'Foundation.fb2',
        sourceUri: 'alex@webdav:/Books/Foundation.fb2',
        format: 'fb2',
        title: 'Foundation',
        author: 'Isaac Asimov',
        p: 42.5,
        t: 50_000,
      },
    ]);
    await putCoverThumbnail({
      bookId: evictedBookId,
      blob: new Blob([new Uint8Array([1, 2, 3, 4])], { type: 'image/webp' }),
      mimeType: 'image/webp',
      width: 120,
      height: 180,
      updatedAt: 50_000,
    });

    const origCreateUrl = URL.createObjectURL;
    const origRevokeUrl = URL.revokeObjectURL;
    let urlCounter = 0;
    URL.createObjectURL = vi.fn(() => `blob:mock-cover-${++urlCounter}`);
    URL.revokeObjectURL = vi.fn();

    try {
      render(h(LibraryView, {}), host);
      await vi.waitFor(() => {
        expect(
          host.querySelector(`[data-testid="book-row-cloud:${evictedBookId}"] img.book-cover-img`)
        ).not.toBeNull();
      });

      const evictedThumbImg = host.querySelector(
        `[data-testid="book-row-cloud:${evictedBookId}"] img.book-cover-img`
      ) as HTMLImageElement | null;
      expect(evictedThumbImg?.src).toContain('blob:mock-cover-');

      // 3. CloudBrowserView matches cloud entries to cached coverThumbnails across view modes
      // and distinguishes single-column List vs compact Small Icons card grid
      const cloudProvider: BookSourceProvider = {
        sourceId: 'webdav:nas-covers',
        providerType: 'webdav',
        displayName: 'Cover NAS',
        getAccountLabel: () => 'alex~nas.example',
        async isAuthenticated() {
          return true;
        },
        async authenticate() {},
        async logout() {},
        async listDirectory() {
          return [
            {
              id: 'dir1',
              name: 'SciFi',
              relativePath: 'Books/SciFi',
              isFolder: true,
              size: 0,
              mtime: 1000,
            },
            {
              id: 'b-found',
              name: 'Foundation.fb2',
              relativePath: 'Books/Foundation.fb2',
              isFolder: false,
              size: 123_456,
              mtime: 50_000,
            },
          ];
        },
        async getFileMeta() {
          return null;
        },
        async downloadFileStream() {
          throw new Error('unused');
        },
      };

      const progressIdx = await getPersistedProgressIndex();
      render(
        h(CloudBrowserView, {
          sourceProvider: cloudProvider,
          cachedBooks: [],
          progressIndex: progressIdx,
          busy: false,
          onBack: () => {},
          onOpenCloudBook: () => {},
          onCacheOrPinCloudBook: () => {},
        }),
        host
      );
      await vi.waitFor(() => {
        expect(host.querySelector('[data-testid="cloud-view-mode-select"]')).not.toBeNull();
        expect(host.querySelector('[data-testid="cloud-file-Foundation.fb2"]')).not.toBeNull();
      });

      const viewSelect = host.querySelector(
        '[data-testid="cloud-view-mode-select"]'
      ) as HTMLSelectElement;

      // List mode: single-column dense list with full-filename row and cover thumbnail
      viewSelect.value = 'list';
      viewSelect.dispatchEvent(new Event('change', { bubbles: true }));
      await vi.waitFor(() => {
        const listContainer = host.querySelector(
          '[data-testid="cloud-entries-list"]'
        ) as HTMLElement;
        expect(listContainer?.getAttribute('data-view-mode')).toBe('list');
        expect(host.querySelector('[data-testid="cloud-thumb-Foundation.fb2"]')).not.toBeNull();
      });
      const listContainer = host.querySelector('[data-testid="cloud-entries-list"]') as HTMLElement;
      expect(listContainer.classList.contains('cloud-entries-list')).toBe(true);
      expect(
        host
          .querySelector('[data-testid="cloud-file-Foundation.fb2"]')
          ?.classList.contains('cloud-entry-icon-card')
      ).toBe(false);

      // Small Icons mode: icon-above-label card grid matching Medium/Large/XLarge family
      viewSelect.value = 'small';
      viewSelect.dispatchEvent(new Event('change', { bubbles: true }));
      await vi.waitFor(() => {
        const smallCard = host.querySelector(
          '[data-testid="cloud-file-Foundation.fb2"]'
        ) as HTMLElement;
        expect(smallCard?.classList.contains('cloud-entry-icon-card')).toBe(true);
        expect(smallCard?.classList.contains('cloud-entry-small')).toBe(true);
        expect(host.querySelector('[data-testid="cloud-thumb-Foundation.fb2"]')).not.toBeNull();
      });

      // 4. Updating a cover thumbnail revokes old objectURL and swaps image live; Remove from history deletes it
      render(h(LibraryView, {}), host);
      await vi.waitFor(() => {
        expect(
          host.querySelector(`[data-testid="book-row-cloud:${evictedBookId}"] img.book-cover-img`)
        ).not.toBeNull();
      });
      const prevThumbSrc = (
        host.querySelector(
          `[data-testid="book-row-cloud:${evictedBookId}"] img.book-cover-img`
        ) as HTMLImageElement
      ).src;
      await putCoverThumbnail({
        bookId: evictedBookId,
        blob: new Blob([new Uint8Array([9, 8, 7, 6])], { type: 'image/webp' }),
        mimeType: 'image/webp',
        width: 120,
        height: 180,
        updatedAt: 60_000,
      });
      await vi.waitFor(() => {
        expect(URL.revokeObjectURL).toHaveBeenCalledWith(prevThumbSrc);
        const nextImg = host.querySelector(
          `[data-testid="book-row-cloud:${evictedBookId}"] img.book-cover-img`
        ) as HTMLImageElement | null;
        expect(nextImg?.src).toBeTruthy();
        expect(nextImg?.src).not.toBe(prevThumbSrc);
      });

      await vi.waitFor(() => {
        expect(
          host.querySelector(`[data-testid="context-btn-cloud:${evictedBookId}"]`)
        ).not.toBeNull();
      });
      (
        host.querySelector(
          `[data-testid="context-btn-cloud:${evictedBookId}"]`
        ) as HTMLButtonElement
      ).click();
      await vi.waitFor(() => {
        expect(host.querySelector('[data-testid="ctx-remove-history"]')).not.toBeNull();
      });
      (host.querySelector('[data-testid="ctx-remove-history"]') as HTMLButtonElement).click();
      await confirmAction();
      await vi.waitFor(async () => {
        expect(await getCoverThumbnail(evictedBookId)).toBeUndefined();
      });
    } finally {
      URL.createObjectURL = origCreateUrl;
      URL.revokeObjectURL = origRevokeUrl;
      resetSavedCloudViewModeForTests();
    }
  });

  it('shows spinning drawer Sync feedback + toast, pulls remote items, and downloads clean case-preserving Dropbox path across devices', async () => {
    const fileStore = createMemoryFileStore();
    setPlatformFileStore(fileStore);

    const sampleFb2 = `<?xml version="1.0" encoding="utf-8"?>
<FictionBook xmlns="http://www.gribuser.ru/xml/fictionbook/2.0">
  <description><title-info>
    <author><first-name>J.R.R.</first-name><last-name>Tolkien</last-name></author>
    <book-title>The Hobbit</book-title>
  </title-info></description>
  <body><section><title><p>An Unexpected Party</p></title><p>In a hole in the ground.</p></section></body>
</FictionBook>`;

    const syncFiles = new Map<string, Uint8Array>();
    const hobbitEntries: ProgressIndexEntry[] = [
      {
        bookId: 'bk_hobbit',
        contentHash: 'ch-hobbit',
        pathSuffix: 'fantasy/the hobbit.fb2',
        fileName: 'the hobbit.fb2',
        sourceId: 'dropbox:deviceA',
        sourceUri: 'dbid%3AAlexFullId123@dropbox:/cloud/dropbox:deviceA/Fantasy/The Hobbit.fb2',
        title: 'The Hobbit',
        author: 'J.R.R. Tolkien',
        p: 42.5,
        t: 9000,
      },
    ];
    syncFiles.set(
      PROGRESS_INDEX_PATH,
      new Uint8Array(gzipSync(new TextEncoder().encode(JSON.stringify(hobbitEntries))))
    );

    let releaseIndexRead!: () => void;
    const indexReadGate = new Promise<void>((resolveGate) => {
      releaseIndexRead = resolveGate;
    });

    const syncProvider: SyncProvider = {
      providerType: 'dropbox',
      displayName: 'Mock Sync',
      async isAuthenticated() {
        return true;
      },
      async authenticate() {},
      async logout() {},
      async readSyncFile(p) {
        if (p === PROGRESS_INDEX_PATH) {
          await indexReadGate;
        }
        return syncFiles.get(p) ?? null;
      },
      async writeSyncFile(p, d) {
        syncFiles.set(p, new Uint8Array(d));
      },
      async deleteSyncFile(p) {
        syncFiles.delete(p);
      },
    };

    const store = getConnectionStore();
    store.upsertDropboxConnection({
      sourceId: 'dropbox:deviceB',
      displayName: 'Personal Dropbox',
      appKey: 'public-key-123',
      booksSubfolder: '',
      accountLabel: 'alex',
      enabled: true,
    });
    store.setActiveSyncSourceId('dropbox:deviceB');

    const dropboxDownloadPaths: string[] = [];
    const tokenKey = 'folio-reader:dropbox:tokens:dropbox:deviceB';
    const tokenMap = new Map<string, string>([
      [
        tokenKey,
        JSON.stringify({
          accessToken: 'valid-token-b',
          expiresAt: Date.now() + 3_600_000,
          accountId: 'dbid:AlexFullId123',
          accountLabel: 'alex',
        }),
      ],
    ]);
    const realDbxProvider = new DropboxProvider({
      sourceId: 'dropbox:deviceB',
      appKey: 'public-key-123',
      displayName: 'Personal Dropbox',
      tokenStorage: {
        getItem: (k) => tokenMap.get(k) ?? null,
        setItem: (k, v) => {
          tokenMap.set(k, v);
        },
        removeItem: (k) => {
          tokenMap.delete(k);
        },
      },
      pkceStorage: {
        getItem: () => null,
        setItem: () => {},
        removeItem: () => {},
      },
      fetchFn: async (input, init) => {
        const url = String(input);
        if (url === 'https://content.dropboxapi.com/2/files/download') {
          const headers = new Headers(init?.headers);
          const arg = JSON.parse(headers.get('Dropbox-API-Arg') ?? '{}') as { path: string };
          dropboxDownloadPaths.push(arg.path);
          return new Response(new TextEncoder().encode(sampleFb2), { status: 200 });
        }
        throw new Error(`Unexpected Dropbox fetch: ${url}`);
      },
    });

    const listProvidersSpy = vi
      .spyOn(store, 'getBookSourceProviders')
      .mockReturnValue([realDbxProvider]);
    const getProviderSpy = vi
      .spyOn(store, 'getBookSourceProvider')
      .mockImplementation((id) => (id === 'dropbox:deviceB' ? realDbxProvider : undefined));

    try {
      configureCloudSyncEngine({
        getSyncProvider: () => syncProvider,
        getBookSourceProviders: () => store.getBookSourceProviders(),
        fileStore,
        compute: nodeCompute,
        now: () => 12_000,
      });

      render(h(LibraryView, {}), host);
      await vi.waitFor(() => {
        expect(host.querySelector('[data-testid="library-menu-btn"]')).not.toBeNull();
      });

      // Open drawer and click Sync Now
      (host.querySelector('[data-testid="library-menu-btn"]') as HTMLButtonElement).click();
      await vi.waitFor(() => {
        expect(host.querySelector('[data-testid="drawer-sync-now"]')).not.toBeNull();
      });
      const syncBtn = host.querySelector('[data-testid="drawer-sync-now"]') as HTMLButtonElement;
      syncBtn.click();
      await vi.waitFor(() => {
        // Active loading / spinning state while sync is running
        expect(syncBtn.disabled).toBe(true);
        expect(syncBtn.textContent).toContain('Syncing');
        expect(syncBtn.querySelector('svg')?.className).toContain('icon-spin');
      });

      releaseIndexRead();
      await vi.waitFor(() => {
        expect(syncBtn.disabled).toBe(false);
        expect(host.querySelector('[data-testid="library-toast"]')?.textContent).toContain(
          'Synced: uploaded 0, updated 1'
        );
        expect(host.querySelector('[data-testid="book-row-cloud:bk_hobbit"]')).not.toBeNull();
      });

      // Remote Recent item is now visible in Library and tapping it downloads clean case-preserving path!
      const hobbitRow = host.querySelector(
        '[data-testid="book-row-cloud:bk_hobbit"]'
      ) as HTMLElement;
      hobbitRow.click();
      await vi.waitFor(() => {
        expect(dropboxDownloadPaths).toEqual(['/Fantasy/The Hobbit.fb2']);
        expect(window.location.hash.startsWith('#/reader/')).toBe(true);
      });
      expect(dropboxDownloadPaths[0]).not.toContain('cloud/dropbox:');
    } finally {
      listProvidersSpy.mockRestore();
      getProviderSpy.mockRestore();
    }

    // Verify CloudConnectionsModal mobile responsive stacking rules exist in app.css
    const cssText = readFileSync(resolve(process.cwd(), 'src/styles/app.css'), 'utf8');
    expect(cssText).toMatch(
      /@media\s*\(max-width:\s*640px\)[\s\S]*\.cloud-conn-toolbar[\s\S]*flex-direction:\s*column/
    );
    expect(cssText).toMatch(/\.cloud-connections-dialog[\s\S]*overflow-x:\s*hidden/);
  });

  it('auto-syncs Recent list on Library mount (throttled), distinguishes local-source icons, and opens cross-device prompt to relink local files at synced position', async () => {
    const fileStore = createMemoryFileStore();
    setPlatformFileStore(fileStore);

    const localFb2 = `<?xml version="1.0" encoding="utf-8"?>
<FictionBook xmlns="http://www.gribuser.ru/xml/fictionbook/2.0">
  <description><title-info>
    <author><first-name>Stanislaw</first-name><last-name>Lem</last-name></author>
    <book-title>Solaris</book-title>
  </title-info></description>
  <body><section><title><p>The Arrival</p></title><p>Ocean surface below.</p></section></body>
</FictionBook>`;

    const syncFiles = new Map<string, Uint8Array>();
    const idxEntries: ProgressIndexEntry[] = [
      {
        bookId: 'bk_local_cross',
        contentHash: 'other-hash-same-book',
        pathSuffix: 'local/solaris.fb2',
        fileName: 'Solaris.fb2',
        sourceUri: 'local:/local/Solaris.fb2',
        title: 'Solaris',
        author: 'Stanislaw Lem',
        p: 67.5,
        t: 9500,
        anchor: {
          chapterId: 'sec-0',
          chapterIndex: 0,
          blockIndex: 1,
          charOffset: 4,
          contextBefore: 'Ocean',
          contextAfter: 'surface',
          globalPercent: 67.5,
          updatedAt: 9500,
        },
      },
    ];
    syncFiles.set(
      'progress-index.json.gz',
      new Uint8Array(gzipSync(new TextEncoder().encode(JSON.stringify(idxEntries))))
    );

    let readCalls = 0;
    const syncProvider: SyncProvider = {
      providerType: 'dropbox',
      displayName: 'Mock Sync',
      async isAuthenticated() {
        return true;
      },
      async authenticate() {},
      async logout() {},
      async readSyncFile(p) {
        readCalls += 1;
        return syncFiles.get(p) ?? null;
      },
      async writeSyncFile(p, d) {
        syncFiles.set(p, new Uint8Array(d));
      },
      async deleteSyncFile(p) {
        syncFiles.delete(p);
      },
    };

    let fakeClock = 50_000;
    configureCloudSyncEngine({
      getSyncProvider: () => syncProvider,
      fileStore,
      compute: nodeCompute,
      now: () => fakeClock,
    });

    // Navigating to Library automatically pulls Recent items without manual Sync click.
    render(h(LibraryView, {}), host);
    await vi.waitFor(() => {
      expect(readCalls).toBeGreaterThan(0);
      expect(host.querySelector('[data-testid="book-row-cloud:bk_local_cross"]')).not.toBeNull();
    });

    const callsAfterFirstMount = readCalls;

    // Remounting immediately within throttle window (20s) does NOT spam background sync calls.
    render(null, host);
    fakeClock = 55_000;
    render(h(LibraryView, {}), host);
    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="book-row-cloud:bk_local_cross"]')).not.toBeNull();
    });
    expect(readCalls).toBe(callsAfterFirstMount);

    // Local-origin uncached row displays distinct local icon (never cloud icon).
    const solarisRow = host.querySelector(
      '[data-testid="book-row-cloud:bk_local_cross"]'
    ) as HTMLElement;
    expect(solarisRow.querySelector('[data-testid="book-status-local"]')).not.toBeNull();
    expect(solarisRow.querySelector('[data-testid="book-status-cloud"]')).toBeNull();

    // Tapping uncached local-origin row with NO connected cloud sources skips dialog and triggers file picker directly.
    const fileInput = host.querySelector('[data-testid="file-input"]') as HTMLInputElement;
    const clickSpy = vi.spyOn(fileInput, 'click');
    solarisRow.click();
    await vi.waitFor(() => {
      expect(clickSpy).toHaveBeenCalledTimes(1);
    });
    expect(host.querySelector('[data-testid="parse-error"]')).toBeNull();
    expect(host.querySelector('[data-testid="uncached-book-prompt-modal"]')).toBeNull();

    const pickedFile = new File([localFb2], 'Solaris.fb2', { type: 'application/xml' });
    Object.defineProperty(fileInput, 'files', {
      configurable: true,
      value: [pickedFile],
    });
    fileInput.dispatchEvent(new Event('change', { bubbles: true }));
    await vi.waitFor(() => {
      expect(window.location.hash.startsWith('#/reader/')).toBe(true);
    });
    const importedHash = window.location.hash.replace('#/reader/', '');
    const restoredState = await getBookState(importedHash);
    expect(restoredState?.syncBookId).toBe('bk_local_cross');
    expect(restoredState?.percent).toBe(67.5);
  });

  it('persists synced recent/progressIndex in IndexedDB across simulated page reload and auto-syncs reactively after async ConnectionStore hydration', async () => {
    const syncFiles = new Map<string, Uint8Array>();
    const remoteIndexInitial: ProgressIndexEntry[] = [
      {
        bookId: 'bk_remote_reload',
        contentHash: 'hash-remote-reload',
        pathSuffix: 'books/hyperion.epub',
        fileName: 'hyperion.epub',
        sourceUri: 'alex@dropbox:/books/hyperion.epub',
        title: 'Hyperion',
        author: 'Dan Simmons',
        p: 33.3,
        t: 8000,
      },
    ];
    syncFiles.set(
      PROGRESS_INDEX_PATH,
      new Uint8Array(gzipSync(new TextEncoder().encode(JSON.stringify(remoteIndexInitial))))
    );

    const syncProvider: SyncProvider = {
      providerType: 'dropbox',
      displayName: 'Mock Sync',
      async isAuthenticated() {
        return true;
      },
      async authenticate() {},
      async logout() {},
      async readSyncFile(p) {
        return syncFiles.get(p) ?? null;
      },
      async writeSyncFile(p, d) {
        syncFiles.set(p, new Uint8Array(d));
      },
      async deleteSyncFile(p) {
        syncFiles.delete(p);
      },
    };

    // 1. Seed a local book + run an initial pull so remote Recent + Index land in IndexedDB.
    await putBookMetadata(
      makeBook({ pathHash: 'local-reload-1', title: 'Local Reload Book', lastOpenedAt: 7000 })
    );
    await putBookState({ pathHash: 'local-reload-1', updatedAt: 7000, percent: 15 });

    const firstEngine = configureCloudSyncEngine({
      getSyncProvider: () => syncProvider,
      fileStore: createMemoryFileStore(),
      compute: nodeCompute,
      now: () => 20_000,
    });
    const firstPull = await firstEngine.syncNow({ forcePull: true });
    expect(firstPull.outcome).toBe('synced');

    // 2. Simulate FULL PAGE RELOAD: wipe all in-memory singletons AND OPFS/fileStore, keep IndexedDB!
    resetCloudSyncEngineForTests();
    resetConnectionStoreForTests();
    resetFolioDBForTests();
    setPlatformFileStore(createMemoryFileStore());

    // Render LibraryView BEFORE any sync engine or network provider is even configured.
    render(h(LibraryView, {}), host);
    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="book-row-local-reload-1"]')).not.toBeNull();
      expect(host.querySelector('[data-testid="book-row-cloud:bk_remote_reload"]')).not.toBeNull();
    });

    // 3. Simulate reload with an async-hydrating ConnectionStore + child mounting BEFORE App configures engine.
    render(null, host);
    resetCloudSyncEngineForTests();
    resetConnectionStoreForTests();

    // Add a second remote book on cloud that hasn't been cached locally yet.
    syncFiles.set(
      PROGRESS_INDEX_PATH,
      new Uint8Array(
        gzipSync(
          new TextEncoder().encode(
            JSON.stringify([
              {
                bookId: 'bk_remote_hydrated',
                contentHash: 'hash-remote-hydrated',
                pathSuffix: 'books/anathem.fb2',
                fileName: 'anathem.fb2',
                sourceId: 'dropbox:main',
                sourceUri: 'alex@dropbox:/books/anathem.fb2',
                title: 'Anathem',
                author: 'Neal Stephenson',
                p: 51.0,
                t: 9900,
              },
              {
                bookId: 'bk_remote_reload',
                contentHash: 'hash-remote-reload',
                pathSuffix: 'books/hyperion.epub',
                fileName: 'hyperion.epub',
                sourceId: 'dropbox:main',
                sourceUri: 'alex@dropbox:/books/hyperion.epub',
                title: 'Hyperion',
                author: 'Dan Simmons',
                p: 33.3,
                t: 8000,
              },
            ] satisfies ProgressIndexEntry[])
          )
        )
      )
    );

    const kvMap = new Map<string, string>();
    const kvStorage: DropboxKeyValueStorage = {
      getItem: (k) => kvMap.get(k) ?? null,
      setItem: (k, v) => {
        kvMap.set(k, v);
      },
      removeItem: (k) => {
        kvMap.delete(k);
      },
    };
    let releaseHydrate!: () => void;
    const hydrateGate = new Promise<void>((r) => {
      releaseHydrate = r;
    });
    const hydratingStore = new ConnectionStore({
      storage: kvStorage,
      sessionStorage: kvStorage,
      hydrate: async () => {
        await hydrateGate;
        hydratingStore.upsertDropboxConnection({
          sourceId: 'dropbox:main',
          displayName: 'Personal Dropbox',
          appKey: 'key-1',
          booksSubfolder: '',
          accountLabel: 'alex',
          enabled: true,
        });
        hydratingStore.setActiveSyncSourceId('dropbox:main');
      },
    });
    setConnectionStoreForTests(hydratingStore);

    // Mount LibraryView FIRST (simulating Preact child mount before parent App effect)
    render(h(LibraryView, {}), host);
    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="book-row-cloud:bk_remote_reload"]')).not.toBeNull();
    });

    // Parent App configures engine after LibraryView mounted, hooking sync provider from hydratingStore
    const reloadedEngine = configureCloudSyncEngine({
      getSyncProvider: () => (hydratingStore.getActiveSyncSourceId() ? syncProvider : null),
      fileStore: createMemoryFileStore(),
      compute: nodeCompute,
      now: () => 60_000,
    });
    const syncUpdatedEvents: number[] = [];
    const unsubUpdated = reloadedEngine.onSyncUpdated((ev) => {
      syncUpdatedEvents.push(ev.pulledBooks);
    });

    // Wait for async hydration + auto-sync + reactive LibraryView refresh without manual Sync click!
    releaseHydrate();
    await vi.waitFor(() => {
      expect(syncUpdatedEvents.length).toBeGreaterThan(0);
      expect(
        host.querySelector('[data-testid="book-row-cloud:bk_remote_hydrated"]')
      ).not.toBeNull();
      expect(host.querySelector('[data-testid="book-row-cloud:bk_remote_reload"]')).not.toBeNull();
    });
    unsubUpdated();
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

  describe('library open intent', () => {
    const sourceId = 'webdav:race';
    const remoteEntry = (name: string): CloudFileEntry => ({
      id: name,
      name,
      relativePath: name,
      isFolder: false,
      size: 100,
      mtime: 500,
      eTag: 'new',
    });
    const row = (key: string) => host.querySelector<HTMLElement>(`[data-testid="book-row-${key}"]`);
    const busy = () => host.querySelector('[data-testid="parse-progress"]')?.textContent;
    const result = (pathHash: string): cloudLoader.OpenCloudBookResult => ({
      kind: 'book',
      metadata: makeBook({ pathHash }),
      fromCache: false,
    });

    async function setup() {
      const store = getConnectionStore();
      store.upsertWebDavConnection({
        sourceId,
        displayName: 'Race',
        baseUrl: 'https://nas.example/dav',
        booksRootPath: '',
      });
      const meta = vi.fn(async (path: string): Promise<CloudFileEntry | null> => remoteEntry(path));
      const provider: BookSourceProvider = {
        sourceId,
        providerType: 'webdav',
        displayName: 'Race',
        isAuthenticated: async () => true,
        authenticate: async () => {},
        logout: async () => {},
        getFileMeta: meta,
        listDirectory: async () => [],
        downloadFileStream: vi.fn(),
        getAccountLabel: () => 'nas.example',
      };
      vi.spyOn(store, 'getBookSourceProvider').mockReturnValue(provider);
      vi.spyOn(store, 'getBookSourceProviders').mockReturnValue([provider]);
      await putBookMetadata(
        makeBook({
          pathHash: 'A',
          relativePath: 'A.fb2',
          fileName: 'A.fb2',
          sourceId,
          sourceUri: 'nas.example@webdav:/A.fb2',
          opfsKey: 'books/A',
          remoteEtag: 'old',
        })
      );
      await putPersistedProgressIndex([
        {
          bookId: 'B',
          fileName: 'B.fb2',
          pathSuffix: 'B.fb2',
          contentHash: 'hash-B',
          sourceId,
          sourceUri: 'nas.example@webdav:/B.fb2',
          p: 5,
          t: 1,
        },
      ]);
      render(h(LibraryView, {}), host);
      await vi.waitFor(() => expect(row('cloud:B')).not.toBeNull());
      return meta;
    }

    afterEach(() => vi.restoreAllMocks());

    it('does not navigate on a stale cached probe, or start a stale uncached download', async () => {
      const meta = await setup();
      const a = deferred<CloudFileEntry | null>();
      const b = deferred<CloudFileEntry | null>();
      meta.mockReturnValueOnce(a.promise).mockReturnValueOnce(b.promise);
      const load = vi.spyOn(cloudLoader, 'openOrCacheCloudBook');
      row('A')!.click();
      await vi.waitFor(() => expect(meta).toHaveBeenCalledWith('A.fb2'));
      row('cloud:B')!.click();
      await vi.waitFor(() => expect(meta).toHaveBeenCalledWith('B.fb2'));
      await act(async () => {
        a.resolve(null);
      });
      expect(window.location.hash).toBe('#/library');
      // A new device picker supersedes B even if the user picks no file.
      host.querySelector<HTMLButtonElement>('[data-testid="quick-source-local"]')!.click();
      await act(async () => {
        b.resolve(remoteEntry('B.fb2'));
      });
      expect(load).not.toHaveBeenCalled();
      expect(window.location.hash).toBe('#/library');
    });

    it('keeps B busy and opens only B when a superseded download completes', async () => {
      await setup();
      const a = deferred<cloudLoader.OpenCloudBookResult>();
      const b = deferred<cloudLoader.OpenCloudBookResult>();
      const load = vi
        .spyOn(cloudLoader, 'openOrCacheCloudBook')
        .mockReturnValueOnce(a.promise)
        .mockReturnValueOnce(b.promise);
      row('A')!.click();
      await vi.waitFor(() => expect(busy()).toContain('A.fb2'));
      row('cloud:B')!.click();
      await vi.waitFor(() => expect(busy()).toContain('B.fb2'));
      const first = load.mock.calls[0]![0];
      expect(first.signal?.aborted).toBe(true);
      await act(async () => {
        first.onProgress?.({ stage: 'reading', percent: 99 });
        a.resolve(result('A'));
      });
      expect(busy()).toContain('B.fb2');
      expect(window.location.hash).toBe('#/library');
      b.resolve(result('B'));
      await vi.waitFor(() => expect(window.location.hash).toBe('#/reader/B'));
    });

    it('does not open an archive entry after a device import supersedes it and is cancelled', async () => {
      await setup();
      const archive = deferred<IngestResult>();
      const device = deferred<IngestResult>();
      const read = vi
        .spyOn(parserClient, 'importBookStream')
        .mockResolvedValueOnce({
          kind: 'archive-directory',
          opfsKey: 'books/archive',
          archivePath: 'local/archive.zip',
          archiveName: 'archive.zip',
          entries: ['A', 'B'].map((name, entryIndex) => ({
            entryIndex,
            decodedPath: name,
            fileName: name,
            format: 'fb2',
            uncompressedSize: 1,
            compressedSize: 1,
          })),
        })
        .mockReturnValueOnce(device.promise);
      vi.spyOn(parserClient, 'importArchiveEntryFromOpfs').mockReturnValue(archive.promise);
      const pick = (name: string) => {
        host.querySelector<HTMLButtonElement>('[data-testid="quick-source-local"]')!.click();
        const input = host.querySelector<HTMLInputElement>('[data-testid="file-input"]')!;
        Object.defineProperty(input, 'files', {
          configurable: true,
          value: [new File(['test'], name)],
        });
        input.dispatchEvent(new Event('change', { bubbles: true }));
      };
      pick('archive.zip');
      await vi.waitFor(() =>
        expect(host.querySelector('[data-testid="archive-picker"] li')).not.toBeNull()
      );
      host.querySelector<HTMLElement>('[data-testid="archive-picker"] li')!.click();
      pick('device.fb2');
      await act(async () => {
        archive.resolve({ kind: 'book', metadata: makeBook() });
      });
      expect(busy()).toContain('device.fb2');
      host.querySelector<HTMLButtonElement>('[data-testid="cloud-download-cancel-btn"]')!.click();
      await act(async () => {
        read.mock.calls[1]![0].onProgress?.({ stage: 'reading', percent: 99 });
        device.resolve({ kind: 'book', metadata: makeBook() });
      });
      expect(busy()).toBeUndefined();
      expect(window.location.hash).toBe('#/library');
    });

    it.each(['route-away', 'unmount', 'cancel'])(
      'ignores a late download after %s',
      async (action) => {
        await setup();
        const gate = deferred<cloudLoader.OpenCloudBookResult>();
        const load = vi.spyOn(cloudLoader, 'openOrCacheCloudBook').mockReturnValue(gate.promise);
        row('cloud:B')!.click();
        await vi.waitFor(() => expect(busy()).toContain('B.fb2'));
        if (action === 'route-away') window.location.hash = '#/settings';
        else if (action === 'unmount') render(null, host);
        else
          host
            .querySelector<HTMLButtonElement>('[data-testid="cloud-download-cancel-btn"]')!
            .click();
        await act(async () => {
          gate.resolve(result('B'));
        });
        expect(window.location.hash).toBe(action === 'route-away' ? '#/settings' : '#/library');
        await vi.waitFor(() => expect(load.mock.calls[0]![0].signal?.aborted).toBe(true));
        expect(busy()).toBeUndefined();
      }
    );

    it('shows the localized parse error instead of opening the cached book on a corrupt replacement', async () => {
      await setup();
      vi.spyOn(cloudLoader, 'openOrCacheCloudBook').mockRejectedValue(new Error('Invalid EPUB'));
      vi.spyOn(console, 'error').mockImplementation(() => {});
      row('A')!.click();
      await vi.waitFor(() =>
        expect(host.querySelector('[role="alert"]')?.textContent).toBe(
          'Failed to open book: Invalid EPUB'
        )
      );
      expect(window.location.hash).toBe('#/library');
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

  it('CloudConnectionsModal handles state-aware switch transitions (empty local auto-pull, 2-option empty remote, 3-option populated remote, probe failure abort, disable & remove)', async () => {
    const fileStore = createMemoryFileStore();
    setPlatformFileStore(fileStore);

    const dropboxRemoteFiles = new Map<string, Uint8Array>();
    const webdavRemoteFiles = new Map<string, Uint8Array>();
    const webdavVersions = new Map<string, number>();
    const webdavETag = (url: string) => `"rev-${webdavVersions.get(url) ?? 0}"`;
    let webdavProbeStatus = 200;

    const remotePopulatedEntries: ProgressIndexEntry[] = [
      {
        bookId: 'bk_from_nas',
        contentHash: 'hash-from-nas',
        pathSuffix: 'books/anathem.epub',
        fileName: 'anathem.epub',
        sourceUri: 'nas@webdav:/books/anathem.epub',
        title: 'Anathem',
        p: 61,
        t: 11_000,
      },
    ];

    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      if (url === 'https://content.dropboxapi.com/2/files/download') {
        const arg = JSON.parse(new Headers(init?.headers).get('Dropbox-API-Arg') ?? '{}') as {
          path: string;
        };
        const bytes = dropboxRemoteFiles.get(arg.path);
        return bytes
          ? new Response(new Uint8Array(bytes), { status: 200 })
          : new Response(JSON.stringify({ error_summary: 'path/not_found/.' }), { status: 409 });
      }
      if (url === 'https://content.dropboxapi.com/2/files/upload') {
        const arg = JSON.parse(new Headers(init?.headers).get('Dropbox-API-Arg') ?? '{}') as {
          path: string;
        };
        dropboxRemoteFiles.set(arg.path, new Uint8Array(init?.body as Uint8Array));
        return new Response(JSON.stringify({ name: arg.path }), { status: 200 });
      }
      if (url.startsWith('https://nas.example.com/dav')) {
        if (method === 'GET') {
          if (webdavProbeStatus >= 400) {
            return new Response('Auth expired', { status: webdavProbeStatus });
          }
          const bytes = webdavRemoteFiles.get(url);
          return bytes
            ? new Response(new Uint8Array(bytes), { headers: { ETag: webdavETag(url) } })
            : new Response('Not found', { status: 404 });
        }
        if (method === 'MKCOL') {
          return new Response('', { status: 201 });
        }
        if (method === 'PUT') {
          const headers = new Headers(init?.headers);
          const exists = webdavRemoteFiles.has(url);
          const match = headers.get('If-Match');
          if (
            (match !== null && (!exists || match !== webdavETag(url))) ||
            (headers.get('If-None-Match') === '*' && exists)
          ) {
            return new Response(null, { status: 412 });
          }
          webdavRemoteFiles.set(url, new Uint8Array(init?.body as Uint8Array));
          webdavVersions.set(url, (webdavVersions.get(url) ?? 0) + 1);
          return new Response(null, { status: 204 });
        }
      }
      return new Response('', { status: 200 });
    });

    const kvStorage = createMemoryKV({
      'folio-reader:dropbox:tokens:dropbox:default': JSON.stringify({
        accessToken: 'tok-dbx',
        expiresAt: Date.now() + 3_600_000,
      }),
    });
    const store = new ConnectionStore({
      storage: createMemoryKV(),
      sessionStorage: createMemoryKV(),
      providerFactoryOptions: {
        fetchFn: fetchMock,
        tokenStorage: kvStorage,
        pkceStorage: createMemoryKV(),
      },
    });
    store.upsertDropboxConnection({
      sourceId: 'dropbox:default',
      displayName: 'Personal Dropbox',
      appKey: 'app-key-1',
      booksSubfolder: '',
    });
    store.upsertWebDavConnection({
      sourceId: 'webdav:nas',
      displayName: 'Home NAS',
      baseUrl: 'https://nas.example.com/dav',
      booksRootPath: '',
      auth: { type: 'none' },
    });
    setConnectionStoreForTests(store);

    configureCloudSyncEngine({
      getSyncProvider: () => store.getActiveSyncProvider(),
      getActiveSyncSourceId: () => store.getActiveSyncSourceId(),
      fileStore,
      compute: nodeCompute,
      now: () => 50_000,
    });

    const toasted: string[] = [];
    render(
      h(CloudConnectionsModal, {
        open: true,
        onClose: () => {},
        onNotify: (m) => toasted.push(m),
      }),
      host
    );
    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="drawer-sync-backend-select"]')).not.toBeNull();
    });

    // Must NOT have a standalone Push history & settings button
    expect(host.querySelector('[data-testid="push-history-settings-btn"]')).toBeNull();
    const select = host.querySelector(
      '[data-testid="drawer-sync-backend-select"]'
    ) as HTMLSelectElement;

    // 1. Empty local -> populated WebDAV: skips dialog and pulls remote entries directly
    webdavRemoteFiles.set(
      'https://nas.example.com/dav/.cloudreader/progress-index.json.gz',
      new Uint8Array(gzipSync(new TextEncoder().encode(JSON.stringify(remotePopulatedEntries))))
    );
    select.value = 'webdav:nas';
    select.dispatchEvent(new Event('change', { bubbles: true }));
    await vi.waitFor(() => {
      expect(store.getActiveSyncSourceId()).toBe('webdav:nas');
    });
    expect(host.querySelector('[data-testid="sync-switch-dialog"]')).toBeNull();
    expect((await getPersistedProgressIndex()).map((e) => e.bookId)).toEqual(['bk_from_nas']);

    // 2. Non-empty local -> empty Dropbox: shows 2-option + Cancel dialog
    select.value = 'dropbox:default';
    select.dispatchEvent(new Event('change', { bubbles: true }));
    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="sync-switch-upload-local-btn"]')).not.toBeNull();
    });
    expect(host.querySelector('[data-testid="sync-switch-start-empty-btn"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="sync-switch-merge-btn"]')).toBeNull();

    // Cancel reverts dropdown cleanly
    (host.querySelector('[data-testid="sync-switch-cancel-btn"]') as HTMLButtonElement).click();
    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="sync-switch-dialog"]')).toBeNull();
      expect(select.value).toBe('webdav:nas');
    });
    expect(store.getActiveSyncSourceId()).toBe('webdav:nas');

    // Confirm "Upload local history & settings to cloud"
    select.value = 'dropbox:default';
    select.dispatchEvent(new Event('change', { bubbles: true }));
    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="sync-switch-upload-local-btn"]')).not.toBeNull();
    });
    (
      host.querySelector('[data-testid="sync-switch-upload-local-btn"]') as HTMLButtonElement
    ).click();
    await vi.waitFor(() => {
      expect(store.getActiveSyncSourceId()).toBe('dropbox:default');
    });
    expect(dropboxRemoteFiles.has('/.cloudreader/progress-index.json.gz')).toBe(true);

    // 3. Probe failure on WebDAV (401) aborts switch, keeps Dropbox active, shows CloudStorageError toast
    webdavProbeStatus = 401;
    select.value = 'webdav:nas';
    select.dispatchEvent(new Event('change', { bubbles: true }));
    await vi.waitFor(() => {
      expect(toasted.some((m) => m.includes('session expired'))).toBe(true);
    });
    expect(store.getActiveSyncSourceId()).toBe('dropbox:default');
    expect(select.value).toBe('dropbox:default');
    expect(host.querySelector('[data-testid="sync-switch-dialog"]')).toBeNull();

    // 4. Non-empty local -> populated WebDAV: shows 3-option + Cancel dialog (Merge / Use local / Use cloud)
    webdavProbeStatus = 200;
    await putPersistedProgressIndex([
      ...remotePopulatedEntries,
      {
        bookId: 'bk_local_extra',
        contentHash: 'hash-local-extra',
        pathSuffix: 'local/extra.fb2',
        fileName: 'extra.fb2',
        title: 'Local Extra',
        p: 25,
        t: 15_000,
      },
    ]);
    select.value = 'webdav:nas';
    select.dispatchEvent(new Event('change', { bubbles: true }));
    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="sync-switch-merge-btn"]')).not.toBeNull();
    });
    expect(host.querySelector('[data-testid="sync-switch-use-local-btn"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="sync-switch-use-cloud-btn"]')).not.toBeNull();

    // Choose Merge -> preserves both books & uploads
    (host.querySelector('[data-testid="sync-switch-merge-btn"]') as HTMLButtonElement).click();
    await vi.waitFor(() => {
      expect(store.getActiveSyncSourceId()).toBe('webdav:nas');
    });
    expect((await getPersistedProgressIndex()).map((e) => e.bookId)).toEqual([
      'bk_local_extra',
      'bk_from_nas',
    ]);

    // 5. Switch to Local-only -> preserves local progressIndex & shows toast
    select.value = '';
    select.dispatchEvent(new Event('change', { bubbles: true }));
    await vi.waitFor(() => {
      expect(store.getActiveSyncSourceId()).toBeNull();
    });
    expect(toasted.some((m) => m.includes('kept locally'))).toBe(true);
    expect((await getPersistedProgressIndex()).map((e) => e.bookId)).toContain('bk_from_nas');

    // 6. Re-enable WebDAV and remove active sync account -> falls back to Local-only cleanly preserving history
    select.value = 'webdav:nas';
    select.dispatchEvent(new Event('change', { bubbles: true }));
    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="sync-switch-merge-btn"]')).not.toBeNull();
    });
    (host.querySelector('[data-testid="sync-switch-merge-btn"]') as HTMLButtonElement).click();
    await vi.waitFor(() => {
      expect(store.getActiveSyncSourceId()).toBe('webdav:nas');
    });

    (host.querySelector('[data-testid="remove-conn-webdav:nas"]') as HTMLButtonElement).click();
    await confirmAction();
    await vi.waitFor(() => {
      expect(store.getActiveSyncSourceId()).toBeNull();
    });
    expect((await getPersistedProgressIndex()).map((e) => e.bookId)).toContain('bk_from_nas');
  });

  it('opens "Book not cached" (Open from device / Open from cloud) dialog for uncached unlinked book when cloud sources are connected and opens CloudBrowserView with lookup hint', async () => {
    const fileStore = createMemoryFileStore();
    setPlatformFileStore(fileStore);

    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      if (url.startsWith('https://nas.example.com/dav') && method === 'PROPFIND') {
        return new Response(
          `<?xml version="1.0" encoding="utf-8"?>
<d:multistatus xmlns:d="DAV:">
  <d:response>
    <d:href>/dav/</d:href>
    <d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat>
  </d:response>
  <d:response>
    <d:href>/dav/Dune.fb2</d:href>
    <d:propstat><d:prop><d:getcontentlength>128</d:getcontentlength><d:resourcetype/></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat>
  </d:response>
</d:multistatus>`,
          { status: 207, headers: { 'Content-Type': 'application/xml' } }
        );
      }
      return new Response('', { status: 404 });
    });

    const store = new ConnectionStore({
      storage: createMemoryKV(),
      sessionStorage: createMemoryKV(),
      providerFactoryOptions: {
        fetchFn: fetchMock,
        tokenStorage: createMemoryKV(),
        pkceStorage: createMemoryKV(),
      },
    });
    store.upsertWebDavConnection({
      sourceId: 'webdav:nas',
      displayName: 'Home NAS',
      baseUrl: 'https://nas.example.com/dav',
      booksRootPath: '',
      auth: { type: 'none' },
    });
    setConnectionStoreForTests(store);

    // Uncached local/AlReader entry AND uncached entry from a removed Dropbox account
    await putPersistedProgressIndex([
      {
        bookId: 'bk_unlinked_local',
        contentHash: 'hash-unlinked-local',
        pathSuffix: 'local/dune.fb2',
        fileName: 'Dune.fb2',
        sourceUri: 'local:/local/Dune.fb2',
        format: 'fb2',
        title: 'Dune (AlReader)',
        p: 42.5,
        t: 10_000,
      },
      {
        bookId: 'bk_removed_cloud',
        contentHash: 'hash-removed-cloud',
        pathSuffix: 'books/hyperion.epub',
        fileName: 'Hyperion.epub',
        sourceId: 'dropbox:removed_account',
        sourceUri: 'removed@dropbox:/books/Hyperion.epub',
        format: 'epub',
        title: 'Hyperion',
        p: 31,
        t: 9_000,
      },
    ]);

    render(h(LibraryView, {}), host);
    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="book-row-cloud:bk_removed_cloud"]')).not.toBeNull();
    });

    // Clicking uncached entry from removed account ALSO shows Open from device / Open from cloud dialog
    (host.querySelector('[data-testid="book-row-cloud:bk_removed_cloud"]') as HTMLElement).click();
    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="uncached-book-prompt-modal"]')).not.toBeNull();
    });
    const removedModal = host.querySelector('[data-testid="uncached-book-prompt-modal"]');
    expect(removedModal?.textContent).toContain('Hyperion');
    expect(host.querySelector('[data-testid="uncached-open-device-btn"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="uncached-open-cloud-btn"]')).not.toBeNull();

    // Dismiss and click local/AlReader uncached item
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="uncached-book-prompt-modal"]')).toBeNull();
    });

    (host.querySelector('[data-testid="book-row-cloud:bk_unlinked_local"]') as HTMLElement).click();
    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="uncached-book-prompt-modal"]')).not.toBeNull();
    });
    const promptModal = host.querySelector('[data-testid="uncached-book-prompt-modal"]');
    expect(promptModal?.textContent).toContain('Dune (AlReader)');

    // Clicking "Open from cloud" opens CloudBrowserView with subtle "Looking for:" hint banner
    (host.querySelector('[data-testid="uncached-open-cloud-btn"]') as HTMLButtonElement).click();
    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="cloud-browser-view"]')).not.toBeNull();
      expect(host.querySelector('[data-testid="cloud-lookup-hint"]')?.textContent).toContain(
        'Dune (AlReader)'
      );
    });
  });

  it('CloudConnectionsModal enables extended metadata catalog toggle and shows traffic confirmation warning before scanning', async () => {
    const fb2Sample = `<?xml version="1.0" encoding="utf-8"?><FictionBook><description><title-info><author><first-name>Ursula</first-name><last-name>Le Guin</last-name></author><book-title>Earthsea</book-title><sequence name="Earthsea Cycle" number="1"/><lang>en</lang></title-info></description><body><section><p>Text</p></section></body></FictionBook>`;
    const fb2Bytes = new TextEncoder().encode(fb2Sample);
    const kv = new Map<string, string>();
    const store = new ConnectionStore({
      storage: {
        getItem: (k) => kv.get(k) ?? null,
        setItem: (k, v) => kv.set(k, v),
        removeItem: (k) => kv.delete(k),
      },
      providerFactoryOptions: {
        fetchFn: async (input, init) => {
          const method = (init?.method ?? 'GET').toUpperCase();
          const url = String(input);
          if (method === 'PROPFIND') {
            return new Response(
              `<?xml version="1.0" encoding="utf-8"?>
<d:multistatus xmlns:d="DAV:">
  <d:response><d:href>/dav/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>
  <d:response><d:href>/dav/earthsea.fb2</d:href><d:propstat><d:prop><d:getcontentlength>${fb2Bytes.byteLength}</d:getcontentlength><d:getlastmodified>Thu, 01 Jan 2026 00:00:00 GMT</d:getlastmodified><d:getetag>"e1"</d:getetag></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>
  <d:response><d:href>/dav/cached-unchanged.fb2</d:href><d:propstat><d:prop><d:getcontentlength>512</d:getcontentlength><d:getlastmodified>Thu, 01 Jan 2026 00:00:00 GMT</d:getlastmodified><d:getetag>"u1"</d:getetag></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>
</d:multistatus>`,
              { status: 207 }
            );
          }
          if (method === 'GET') {
            if (url.endsWith('/earthsea.fb2')) {
              return new Response(fb2Bytes, {
                status: 206,
                headers: {
                  'Content-Range': `bytes 0-${fb2Bytes.byteLength - 1}/${fb2Bytes.byteLength}`,
                },
              });
            }
            return new Response(null, { status: 404 });
          }
          if (method === 'MKCOL' || method === 'PUT') {
            return new Response(null, { status: 201 });
          }
          return new Response(null, { status: 405 });
        },
      },
    });
    store.upsertWebDavConnection({
      sourceId: 'webdav:nas-cat',
      displayName: 'Home NAS',
      baseUrl: 'http://localhost:8090/dav',
      booksRootPath: '',
      auth: { type: 'none' },
      metadataCatalogEnabled: false,
    });
    setConnectionStoreForTests(store);

    // Pre-populate 1 unchanged entry so confirmation dialog displays both 1 to-scan and 1 skipped!
    const mtimeMs = Date.parse('Thu, 01 Jan 2026 00:00:00 GMT');
    await saveLocalMetadataCatalog('webdav:nas-cat', {
      schemaVersion: 1,
      updatedAt: 1000,
      entries: [
        {
          path: 'cached-unchanged.fb2',
          size: 512,
          lastModified: mtimeMs,
          etagOrRev: 'u1',
          format: 'fb2',
          title: 'Unchanged Tome',
          authors: ['Same Author'],
          indexedAt: 1000,
        },
      ],
    });

    const notifications: string[] = [];
    render(
      h(CloudConnectionsModal, {
        open: true,
        onClose: () => {},
        onNotify: (msg: string) => notifications.push(msg),
      }),
      host
    );
    // Metadata catalog controls live in the connection's edit form now.
    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="edit-webdav-webdav:nas-cat"]')).not.toBeNull();
    });
    (host.querySelector('[data-testid="edit-webdav-webdav:nas-cat"]') as HTMLButtonElement).click();
    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="catalog-toggle-webdav:nas-cat"]')).not.toBeNull();
    });

    // Toggle opt-in catalog checkbox ON
    const toggle = host.querySelector(
      '[data-testid="catalog-toggle-webdav:nas-cat"]'
    ) as HTMLInputElement;
    expect(toggle.checked).toBe(false);
    toggle.checked = true;
    toggle.dispatchEvent(new Event('change', { bubbles: true }));
    await vi.waitFor(() => {
      expect(store.getConnection('webdav:nas-cat')?.metadataCatalogEnabled).toBe(true);
      expect(host.querySelector('[data-testid="scan-catalog-btn-webdav:nas-cat"]')).not.toBeNull();
    });

    // Click Scan / Update metadata catalog -> shows traffic confirmation dialog
    const scanBtn = host.querySelector(
      '[data-testid="scan-catalog-btn-webdav:nas-cat"]'
    ) as HTMLButtonElement;
    scanBtn.click();
    await vi.waitFor(() => {
      const dialog = host.querySelector('[data-testid="confirm-dialog"]');
      expect(dialog).not.toBeNull();
      expect(dialog?.textContent).toContain('1'); // 1 new/modified & 1 unchanged skipped
    });

    // Confirm scan -> finishes and indexes earthsea.fb2
    (host.querySelector('[data-testid="confirm-dialog-confirm"]') as HTMLButtonElement).click();
    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="confirm-dialog"]')).toBeNull();
      expect(notifications.some((m) => m.includes('1') && m.includes('2'))).toBe(true);
    });
  });

  // Background catalog requests must stay offline even with a real connection store.
  function mockOfflineWebDav() {
    const request = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError('Offline'));
    onTestFinished(() => request.mockRestore());
  }

  it('CloudBrowserView separates filename vs "By metadata" search mode and slices results incrementally at 60 items', async () => {
    mockOfflineWebDav();
    const kv = new Map<string, string>();
    const store = new ConnectionStore({
      storage: {
        getItem: (k) => kv.get(k) ?? null,
        setItem: (k, v) => kv.set(k, v),
        removeItem: (k) => kv.delete(k),
      },
    });
    store.upsertWebDavConnection({
      sourceId: 'webdav:cat',
      displayName: 'Catalog Cloud',
      baseUrl: 'http://localhost:8091/dav',
      booksRootPath: '',
      metadataCatalogEnabled: true,
    });
    setConnectionStoreForTests(store);

    const catalogEntries = [
      {
        path: 'Archive/book01.fb2',
        size: 1024,
        lastModified: 1000,
        format: 'fb2',
        title: 'Dune',
        authors: ['Frank Herbert'],
        series: 'Dune Chronicles',
        seriesIndex: 1,
        indexedAt: 5000,
      },
      {
        path: 'Archive/book02.epub',
        size: 2048,
        lastModified: 2000,
        format: 'epub',
        title: 'The Fall of Hyperion',
        authors: ['Dan Simmons'],
        series: 'Hyperion Cantos',
        seriesIndex: 2,
        indexedAt: 5000,
      },
    ];
    for (let i = 1; i <= 125; i++) {
      catalogEntries.push({
        path: `Bulk/file_${String(i).padStart(3, '0')}.fb2`,
        size: 1024 + i,
        lastModified: 3000 + i,
        format: 'fb2',
        title: `Bulk Saga ${i}`,
        authors: ['Bulk Author'],
        series: 'Saga Cycle',
        seriesIndex: i,
        indexedAt: 5000,
      });
    }

    await saveLocalMetadataCatalog('webdav:cat', {
      schemaVersion: 1,
      updatedAt: 5000,
      entries: catalogEntries,
    });

    const sourceProvider: BookSourceProvider = {
      sourceId: 'webdav:cat',
      providerType: 'webdav',
      displayName: 'Catalog Cloud',
      isAuthenticated: async () => true,
      authenticate: async () => {},
      logout: async () => {},
      listDirectory: async () => [
        {
          id: 'Archive',
          name: 'Archive',
          relativePath: 'Archive',
          isFolder: true,
          size: 0,
          mtime: 1000,
        },
        {
          id: 'Archive/book01.fb2',
          name: 'book01.fb2',
          relativePath: 'Archive/book01.fb2',
          isFolder: false,
          size: 1024,
          mtime: 1000,
        },
      ],
      getFileMeta: async () => null,
      downloadFileStream: async () => new ReadableStream(),
    };

    render(
      h(CloudBrowserView, {
        sourceProvider,
        cachedBooks: [],
        progressIndex: [],
        busy: false,
        onBack: () => {},
        onOpenCloudBook: () => {},
        onCacheOrPinCloudBook: () => {},
      }),
      host
    );
    // The metadata toggle renders only after the async catalog load sets
    // hasIndexedCatalog, which is independent of the directory listing, so
    // waiting for the search input + folder row alone can pass before the
    // toggle exists (seen as a full-suite flake, worse on slower CI runners).
    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="cloud-search-input"]')).not.toBeNull();
      expect(host.querySelector('[data-testid="cloud-folder-Archive"]')).not.toBeNull();
      expect(host.querySelector('[data-testid="cloud-search-metadata-toggle"]')).not.toBeNull();
    });

    const searchInput = host.querySelector(
      '[data-testid="cloud-search-input"]'
    ) as HTMLInputElement;
    const metaToggle = host.querySelector(
      '[data-testid="cloud-search-metadata-toggle"]'
    ) as HTMLInputElement;
    expect(metaToggle).not.toBeNull();
    expect(metaToggle.checked).toBe(false);

    // 1. Default unchecked mode: strict entry.name search (instant 0ms dispatch) must NOT return author-only match "Herbert"
    searchInput.value = 'Herbert';
    searchInput.dispatchEvent(new Event('input', { bubbles: true }));
    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="cloud-folder-Archive"]')).toBeNull();
    });
    expect(host.querySelector('[data-testid="cloud-file-book01.fb2"]')).toBeNull();

    // 2. Enable "By metadata" -> strict catalog metadata search finds Frank Herbert's Dune
    metaToggle.checked = true;
    metaToggle.dispatchEvent(new Event('change', { bubbles: true }));
    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="cloud-meta-book01.fb2"]')).not.toBeNull();
    });

    const book01Meta = host.querySelector('[data-testid="cloud-meta-book01.fb2"]');
    expect(book01Meta?.textContent).toContain('Dune');
    expect(book01Meta?.textContent).toContain('Frank Herbert');
    expect(book01Meta?.textContent).toContain('Dune Chronicles #1');
    expect(host.querySelector('[data-testid="cloud-file-book01.fb2"]')?.textContent).toContain(
      'Archive/book01.fb2'
    );

    // Search by Series ("Cantos") - instant 0ms worker dispatch!
    searchInput.value = 'Cantos';
    searchInput.dispatchEvent(new Event('input', { bubbles: true }));
    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="cloud-meta-book02.epub"]')).not.toBeNull();
    });

    const book02Meta = host.querySelector('[data-testid="cloud-meta-book02.epub"]');
    expect(book02Meta?.textContent).toContain('The Fall of Hyperion');
    expect(book02Meta?.textContent).toContain('Dan Simmons');
    expect(book02Meta?.textContent).toContain('Hyperion Cantos #2');

    // 3. Large result set (>60 matches) renders incremental initial slice of 60 rows + load-more sentinel
    searchInput.value = 'Bulk Author';
    searchInput.dispatchEvent(new Event('input', { bubbles: true }));
    await vi.waitFor(() => {
      expect(host.querySelectorAll('[data-testid^="cloud-file-file_"]').length).toBe(60);
      expect(host.querySelector('[data-testid="cloud-load-more-sentinel"]')?.textContent).toContain(
        '60 / 125'
      );
    });
  });

  it('CloudConnectionsModal persists WebDAV read-only setting and CloudBrowserView hides write controls when read-only', async () => {
    mockOfflineWebDav();
    const kv = new Map<string, string>();
    const store = new ConnectionStore({
      storage: {
        getItem: (k) => kv.get(k) ?? null,
        setItem: (k, v) => kv.set(k, v),
        removeItem: (k) => kv.delete(k),
      },
    });
    setConnectionStoreForTests(store);

    render(
      h(CloudConnectionsModal, {
        open: true,
        onClose: () => {},
      }),
      host
    );
    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="add-connection-btn"]')).not.toBeNull();
    });

    (host.querySelector('[data-testid="add-connection-btn"]') as HTMLButtonElement).click();
    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="add-provider-type-select"]')).not.toBeNull();
    });
    const select = host.querySelector(
      '[data-testid="add-provider-type-select"]'
    ) as HTMLSelectElement;
    select.value = 'webdav';
    select.dispatchEvent(new Event('change', { bubbles: true }));
    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="webdav-url-input"]')).not.toBeNull();
    });

    (host.querySelector('[data-testid="webdav-url-input"]') as HTMLInputElement).value =
      'http://localhost:8089/ro';
    (host.querySelector('[data-testid="webdav-url-input"]') as HTMLInputElement).dispatchEvent(
      new Event('input', { bubbles: true })
    );
    const roCheckbox = host.querySelector(
      '[data-testid="webdav-readonly-checkbox"]'
    ) as HTMLInputElement;
    expect(roCheckbox.checked).toBe(false);
    roCheckbox.checked = true;
    roCheckbox.dispatchEvent(new Event('change', { bubbles: true }));
    await vi.waitFor(() => {
      expect(roCheckbox.checked).toBe(true);
    });

    (host.querySelector('[data-testid="webdav-save-btn"]') as HTMLButtonElement).click();
    await vi.waitFor(() => {
      expect(store.getConnection('webdav:default')).toBeDefined();
    });

    const saved = store.getConnection('webdav:default');
    expect(saved?.providerType).toBe('webdav');
    if (saved?.providerType === 'webdav') {
      expect(saved.readOnly).toBe(true);
    }
    const provider = store.getBookSourceProvider('webdav:default')!;
    expect(provider.canWrite).toBe(false);

    // Render CloudBrowserView on read-only provider -> Upload / New Folder / ⋮ menus must NOT exist
    render(null, host);
    const roBrowserProvider: BookSourceProvider = {
      sourceId: 'webdav:default',
      providerType: 'webdav',
      displayName: 'RO NAS',
      canWrite: false,
      isAuthenticated: async () => true,
      authenticate: async () => {},
      logout: async () => {},
      listDirectory: async () => [
        {
          id: '1',
          name: 'ReadOnly.epub',
          relativePath: 'ReadOnly.epub',
          isFolder: false,
          size: 100,
          mtime: 1000,
        },
      ],
      getFileMeta: async () => null,
      downloadFileStream: async () => new ReadableStream(),
    };
    render(
      h(CloudBrowserView, {
        sourceProvider: roBrowserProvider,
        cachedBooks: [],
        progressIndex: [],
        busy: false,
        onBack: () => {},
        onOpenCloudBook: () => {},
        onCacheOrPinCloudBook: () => {},
      }),
      host
    );
    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="cloud-file-ReadOnly.epub"]')).not.toBeNull();
    });

    expect(host.querySelector('[data-testid="cloud-upload-btn"]')).toBeNull();
    expect(host.querySelector('[data-testid="cloud-new-folder-btn"]')).toBeNull();
    expect(host.querySelector('[data-testid="cloud-entry-menu-btn-ReadOnly.epub"]')).toBeNull();
  });

  it('CloudBrowserView supports New Folder, Upload, Rename, Delete confirmation, and evicts nested dirCache/catalog entries', async () => {
    mockOfflineWebDav();
    const kv = new Map<string, string>();
    const store = new ConnectionStore({
      storage: {
        getItem: (k) => kv.get(k) ?? null,
        setItem: (k, v) => kv.set(k, v),
        removeItem: (k) => kv.delete(k),
      },
    });
    store.upsertWebDavConnection({
      sourceId: 'webdav:rw',
      displayName: 'Writable NAS',
      baseUrl: 'http://localhost:8092/dav',
      booksRootPath: '',
      metadataCatalogEnabled: true,
    });
    setConnectionStoreForTests(store);

    let rootEntries: CloudFileEntry[] = [
      {
        id: 'f1',
        name: 'OldFolder',
        relativePath: 'OldFolder',
        isFolder: true,
        size: 0,
        mtime: 1000,
      },
      {
        id: 'b1',
        name: 'Book.epub',
        relativePath: 'Book.epub',
        isFolder: false,
        size: 512,
        mtime: 1000,
      },
    ];

    // Pre-populate nested folder cache & catalog entries under OldFolder to verify eviction & updates
    await putCachedDirectoryListing('webdav:rw', 'OldFolder', [
      {
        id: 'nf',
        name: 'Child.fb2',
        relativePath: 'OldFolder/Child.fb2',
        isFolder: false,
        size: 50,
        mtime: 500,
      },
    ]);
    await putCachedDirectoryListing('webdav:rw', 'OldFolder/Sub', [
      {
        id: 'nf2',
        name: 'Deep.fb2',
        relativePath: 'OldFolder/Sub/Deep.fb2',
        isFolder: false,
        size: 60,
        mtime: 500,
      },
    ]);
    await saveLocalMetadataCatalog('webdav:rw', {
      schemaVersion: 1,
      updatedAt: 1000,
      entries: [
        {
          path: 'OldFolder/Child.fb2',
          size: 50,
          lastModified: 500,
          format: 'fb2',
          title: 'Child',
          authors: ['A'],
          indexedAt: 1000,
        },
        {
          path: 'Book.epub',
          size: 512,
          lastModified: 1000,
          format: 'epub',
          title: 'Book',
          authors: ['B'],
          indexedAt: 1000,
        },
      ],
    });

    const rwProvider: BookSourceProvider = {
      sourceId: 'webdav:rw',
      providerType: 'webdav',
      displayName: 'Writable NAS',
      canWrite: true,
      isAuthenticated: async () => true,
      authenticate: async () => {},
      logout: async () => {},
      listDirectory: async () => [...rootEntries],
      getFileMeta: async () => null,
      downloadFileStream: async () => new ReadableStream(),
      createFolder: async (_parent, folderName) => {
        rootEntries = [
          ...rootEntries,
          {
            id: folderName,
            name: folderName,
            relativePath: folderName,
            isFolder: true,
            size: 0,
            mtime: 2000,
          },
        ];
      },
      uploadFile: async (_parent, file, onProgress) => {
        onProgress?.(file.size, file.size);
        rootEntries = [
          ...rootEntries,
          {
            id: file.name,
            name: file.name,
            relativePath: file.name,
            isFolder: false,
            size: file.size,
            mtime: 3000,
          },
        ];
      },
      renameEntry: async (entryPath, newName, isFolder) => {
        rootEntries = rootEntries.map((item) =>
          item.relativePath === entryPath
            ? { ...item, name: newName, relativePath: newName, isFolder }
            : item
        );
      },
      deleteEntry: async (entryPath) => {
        rootEntries = rootEntries.filter((item) => item.relativePath !== entryPath);
      },
    };

    render(
      h(CloudBrowserView, {
        sourceProvider: rwProvider,
        cachedBooks: [],
        progressIndex: [],
        busy: false,
        onBack: () => {},
        onOpenCloudBook: () => {},
        onCacheOrPinCloudBook: () => {},
      }),
      host
    );
    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="cloud-new-folder-btn"]')).not.toBeNull();
      expect(host.querySelector('[data-testid="cloud-folder-OldFolder"]')).not.toBeNull();
    });

    // Opening file actions must not insert their labels into the filename's layout.
    const fileRow = host.querySelector('[data-testid="cloud-file-Book.epub"]')!;
    const actionsButton = fileRow.querySelector<HTMLButtonElement>('[aria-haspopup="dialog"]')!;
    actionsButton.click();
    await vi.waitFor(() => {
      const dialog = host.querySelector('[data-testid="cloud-entry-menu-Book.epub"]');
      expect(dialog?.getAttribute('role')).toBe('dialog');
      expect(fileRow.contains(dialog)).toBe(false);
      expect(dialog?.querySelector('[data-testid="cloud-menu-rename-Book.epub"]')).not.toBeNull();
      expect(dialog?.querySelector('[data-testid="cloud-menu-delete-Book.epub"]')).not.toBeNull();
    });
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    await vi.waitFor(() => expect(actionsButton.getAttribute('aria-expanded')).toBe('false'));

    // 1. Create folder validation rejects ".." / "/" and creates valid folder
    (host.querySelector('[data-testid="cloud-new-folder-btn"]') as HTMLButtonElement).click();
    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="cloud-new-folder-input"]')).not.toBeNull();
    });
    const nfInput = host.querySelector(
      '[data-testid="cloud-new-folder-input"]'
    ) as HTMLInputElement;
    nfInput.value = 'Bad/Folder';
    nfInput.dispatchEvent(new Event('input', { bubbles: true }));
    await Promise.resolve();
    await Promise.resolve();
    (host.querySelector('[data-testid="cloud-new-folder-submit"]') as HTMLButtonElement).click();
    await vi.waitFor(() => {
      expect(
        host.querySelector('[data-testid="cloud-new-folder-modal"] .error-banner')?.textContent
      ).toContain('/');
    });

    nfInput.value = 'AddedDir';
    nfInput.dispatchEvent(new Event('input', { bubbles: true }));
    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="cloud-new-folder-modal"] .error-banner')).toBeNull();
    });
    (host.querySelector('[data-testid="cloud-new-folder-submit"]') as HTMLButtonElement).click();
    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="cloud-folder-AddedDir"]')).not.toBeNull();
    });

    // 1b. Upload file via hidden multi-file picker. The accept list must
    // stay restricted to book extensions: without it Android Firefox
    // receives a */* picker intent and prompts for media permissions.
    const uploadInput = host.querySelector(
      '[data-testid="cloud-upload-file-input"]'
    ) as HTMLInputElement;
    expect(uploadInput.accept).toBe(
      '.fb2,.epub,.txt,.docx,.doc,.rtf,.pdf,.djvu,.djv,.zip,.fb2.zip'
    );
    const uploadFile = new File([new Uint8Array([1, 2, 3])], 'Uploaded.fb2', { type: 'text/xml' });
    Object.defineProperty(uploadInput, 'files', { value: [uploadFile], configurable: true });
    uploadInput.dispatchEvent(new Event('change', { bubbles: true }));
    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="cloud-file-Uploaded.fb2"]')).not.toBeNull();
    });

    // 2. Rename OldFolder -> RenamedFolder via context menu, evicting descendant caches & rewriting catalog path
    (
      host.querySelector('[data-testid="cloud-entry-menu-btn-OldFolder"]') as HTMLButtonElement
    ).click();
    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="cloud-menu-rename-OldFolder"]')).not.toBeNull();
    });
    (
      host.querySelector('[data-testid="cloud-menu-rename-OldFolder"]') as HTMLButtonElement
    ).click();
    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="cloud-rename-input"]')).not.toBeNull();
    });
    const renameInput = host.querySelector(
      '[data-testid="cloud-rename-input"]'
    ) as HTMLInputElement;
    renameInput.value = 'RenamedFolder';
    renameInput.dispatchEvent(new Event('input', { bubbles: true }));
    await Promise.resolve();
    await Promise.resolve();
    (host.querySelector('[data-testid="cloud-rename-submit"]') as HTMLButtonElement).click();
    await vi.waitFor(async () => {
      expect(host.querySelector('[data-testid="cloud-folder-RenamedFolder"]')).not.toBeNull();
      expect(await getCachedDirectoryListing('webdav:rw', 'OldFolder')).toBeNull();
      expect(await getCachedDirectoryListing('webdav:rw', 'OldFolder/Sub')).toBeNull();
      const renamedCat = await getLocalMetadataCatalog('webdav:rw');
      expect(renamedCat?.entries.some((e) => e.path === 'RenamedFolder/Child.fb2')).toBe(true);
    });

    // 3. Delete RenamedFolder with folder warning confirmation -> prunes catalog entries cleanly
    (
      host.querySelector('[data-testid="cloud-entry-menu-btn-RenamedFolder"]') as HTMLButtonElement
    ).click();
    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="cloud-menu-delete-RenamedFolder"]')).not.toBeNull();
    });
    (
      host.querySelector('[data-testid="cloud-menu-delete-RenamedFolder"]') as HTMLButtonElement
    ).click();
    await vi.waitFor(() => {
      const delDialog = host.querySelector('[data-testid="confirm-dialog"]');
      expect(delDialog).not.toBeNull();
      expect(delDialog?.textContent).toContain('RenamedFolder');
      expect(delDialog?.textContent).toContain('contents');
    });
    (host.querySelector('[data-testid="confirm-dialog-confirm"]') as HTMLButtonElement).click();
    await vi.waitFor(async () => {
      expect(host.querySelector('[data-testid="cloud-folder-RenamedFolder"]')).toBeNull();
      const afterDelCat = await getLocalMetadataCatalog('webdav:rw');
      expect(afterDelCat?.entries.map((e) => e.path)).toEqual(['Book.epub']);
    });
  });

  it('LibraryView renders horizontal Quick Sources strip above Recent books and CloudBrowserView steps up parent folders on ← & popstate', async () => {
    const kv = new Map<string, string>();
    const store = new ConnectionStore({
      storage: {
        getItem: (k) => kv.get(k) ?? null,
        setItem: (k, v) => kv.set(k, v),
        removeItem: (k) => kv.delete(k),
      },
    });
    store.upsertWebDavConnection({
      sourceId: 'webdav:nas',
      displayName: 'Home nas',
      baseUrl: 'http://localhost:8095/dav',
      booksRootPath: '',
    });
    setConnectionStoreForTests(store);

    const mockProvider: BookSourceProvider = {
      sourceId: 'webdav:nas',
      providerType: 'webdav',
      displayName: 'Home nas',
      canWrite: true,
      isAuthenticated: async () => true,
      authenticate: async () => {},
      logout: async () => {},
      listDirectory: async (relPath) => {
        if (relPath === '') {
          return [
            {
              id: 'a',
              name: 'Author',
              relativePath: 'Author',
              isFolder: true,
              size: 0,
              mtime: 100,
            },
          ];
        }
        if (relPath === 'Author') {
          return [
            {
              id: 's',
              name: 'Series',
              relativePath: 'Author/Series',
              isFolder: true,
              size: 0,
              mtime: 100,
            },
          ];
        }
        if (relPath === 'Author/Series') {
          return [
            {
              id: 'b',
              name: 'Tome.fb2',
              relativePath: 'Author/Series/Tome.fb2',
              isFolder: false,
              size: 512,
              mtime: 100,
            },
          ];
        }
        return [];
      },
      getFileMeta: async () => null,
      downloadFileStream: async () => new ReadableStream(),
    };
    const origGet = store.getBookSourceProvider.bind(store);
    vi.spyOn(store, 'getBookSourceProvider').mockImplementation((id) =>
      id === 'webdav:nas' ? mockProvider : origGet(id)
    );

    window.location.hash = '#/library';
    render(h(LibraryView, {}), host);
    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="quick-sources-strip"]')).not.toBeNull();
    });

    // Quick Sources Strip appears above Recent books with cloud chip + Open from device
    const nasChip = host.querySelector(
      '[data-testid="quick-source-webdav:nas"]'
    ) as HTMLButtonElement;
    const localChip = host.querySelector('[data-testid="quick-source-local"]') as HTMLButtonElement;
    expect(nasChip?.textContent).toContain('Home nas');
    expect(localChip?.textContent).toContain('Open from device');

    // Click cloud chip -> opens CloudBrowserView at root
    nasChip.click();
    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="cloud-browser-view"]')).not.toBeNull();
      expect(host.querySelector('[data-testid="cloud-folder-Author"]')).not.toBeNull();
    });
    const backBtn = host.querySelector('[data-testid="cloud-back-btn"]') as HTMLButtonElement;
    expect(backBtn.getAttribute('aria-label')).toBe('Back to Recent books');

    // Navigate Root -> Author -> Series
    (host.querySelector('[data-testid="cloud-folder-Author"]') as HTMLElement).click();
    await vi.waitFor(() => {
      expect(backBtn.getAttribute('aria-label')).toBe('Up to parent folder');
      expect(host.querySelector('[data-testid="cloud-folder-Series"]')).not.toBeNull();
    });
    (host.querySelector('[data-testid="cloud-folder-Series"]') as HTMLElement).click();
    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="cloud-file-Tome.fb2"]')).not.toBeNull();
    });

    // First ← click navigates UP from Author/Series -> Author (does NOT exit CloudBrowserView!)
    backBtn.click();
    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="cloud-browser-view"]')).not.toBeNull();
      expect(host.querySelector('[data-testid="cloud-folder-Series"]')).not.toBeNull();
    });

    // Simulate mobile browser Back swipe (`popstate`) into Root
    window.history.pushState(null, '', '#/cloud/webdav%3Anas');
    window.dispatchEvent(new PopStateEvent('popstate'));
    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="cloud-folder-Author"]')).not.toBeNull();
      expect(backBtn.getAttribute('aria-label')).toBe('Back to Recent books');
    });

    // Final ← click at root returns to Recent books (LibraryView)
    backBtn.click();
    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="cloud-browser-view"]')).toBeNull();
      expect(host.querySelector('[data-testid="recent-books-section"]')).not.toBeNull();
    });
  });

  it('CloudBrowserView displays "Updated" badge when remote eTag/size/mtime changed and refreshes cached book on upload overwrite', async () => {
    const sampleV1 = `<?xml version="1.0" encoding="utf-8"?><FictionBook><description><title-info><author><first-name>A</first-name><last-name>B</last-name></author><book-title>Serial</book-title></title-info></description><body><section><title><p>Ch1</p></title><p>${'X'.repeat(800)}</p></section></body></FictionBook>`;
    const sampleV2 = `<?xml version="1.0" encoding="utf-8"?><FictionBook><description><title-info><author><first-name>A</first-name><last-name>B</last-name></author><book-title>Serial</book-title></title-info></description><body><section><title><p>Ch1</p></title><p>${'X'.repeat(800)}</p></section><section><title><p>Ch2</p></title><p>${'Y'.repeat(800)}</p></section></body></FictionBook>`;
    const v2Bytes = new TextEncoder().encode(sampleV2);
    setPlatformFileStore(createMemoryFileStore());
    const v1Hash = await computePathHash('cloud/webdav:upd/Serial.fb2');

    await putBookMetadata(
      makeBook({
        pathHash: v1Hash,
        relativePath: 'cloud/webdav:upd/Serial.fb2',
        fileName: 'Serial.fb2',
        title: 'Serial',
        sourceId: 'webdav:upd',
        opfsKey: `raw_${v1Hash}_Serial.fb2`,
        fileSize: sampleV1.length,
        totalChars: 800,
        chapterCount: 1,
        chapterWeights: [800],
        chapterIds: ['ch0'],
        remoteEtag: 'etag-old',
        remoteSize: sampleV1.length,
        remoteMtime: 1000,
      })
    );
    await putBookState({
      pathHash: v1Hash,
      updatedAt: 5000,
      percent: 50,
      anchor: {
        chapterId: 'ch0',
        chapterIndex: 0,
        blockIndex: 1,
        charOffset: 400,
        contextBefore: 'XX',
        contextAfter: 'XX',
        globalPercent: 50,
        updatedAt: 5000,
      },
    });

    let remoteMeta: CloudFileEntry = {
      id: 'Serial.fb2',
      name: 'Serial.fb2',
      relativePath: 'Serial.fb2',
      isFolder: false,
      size: v2Bytes.byteLength,
      mtime: 9000,
      eTag: 'etag-external-new',
    };
    const provider: BookSourceProvider = {
      sourceId: 'webdav:upd',
      providerType: 'webdav',
      displayName: 'Update NAS',
      canWrite: true,
      isAuthenticated: async () => true,
      authenticate: async () => {},
      logout: async () => {},
      listDirectory: async () => [remoteMeta],
      getFileMeta: async () => remoteMeta,
      downloadFileStream: async () => new ReadableStream(),
      uploadFile: async (_parent, file) => {
        remoteMeta = {
          ...remoteMeta,
          size: file.size,
          mtime: 12_000,
          eTag: 'etag-uploaded-v2',
        };
      },
    };

    const cachedBooks = [await getBookMetadata(v1Hash)].filter(Boolean) as BookMetadata[];
    let libRefreshes = 0;
    render(
      h(CloudBrowserView, {
        sourceProvider: provider,
        cachedBooks,
        progressIndex: [],
        busy: false,
        onBack: () => {},
        onLibraryRefresh: () => {
          libRefreshes += 1;
        },
        onOpenCloudBook: () => {},
        onCacheOrPinCloudBook: () => {},
      }),
      host
    );
    await vi.waitFor(() => {
      // Shows "Updated" badge while cached book has older eTag
      const updatedBadge = host.querySelector('[data-testid="cloud-updated-Serial.fb2"]');
      expect(updatedBadge).not.toBeNull();
      expect(updatedBadge?.textContent).toBe('Updated');
    });

    // Overwrite via uploadFile -> immediately refreshes cached book & recalculates % and fileSize
    const uploadInput = host.querySelector(
      '[data-testid="cloud-upload-file-input"]'
    ) as HTMLInputElement;
    const v2File = new File([v2Bytes], 'Serial.fb2', { type: 'text/xml', lastModified: 12_000 });
    Object.defineProperty(uploadInput, 'files', { value: [v2File], configurable: true });
    uploadInput.dispatchEvent(new Event('change', { bubbles: true }));
    await vi.waitFor(() =>
      expect(host.querySelector('.confirm-dialog-message')?.textContent).toContain('Serial.fb2')
    );
    host.querySelector<HTMLButtonElement>('[data-testid="confirm-dialog-cancel"]')!.click();
    expect((await getBookMetadata(v1Hash))?.remoteEtag).not.toBe('etag-uploaded-v2');
    Object.defineProperty(uploadInput, 'files', { value: [v2File], configurable: true });
    uploadInput.dispatchEvent(new Event('change', { bubbles: true }));
    await confirmAction();
    await vi.waitFor(async () => {
      expect(libRefreshes).toBeGreaterThanOrEqual(1);
      const refreshedMeta = await getBookMetadata(v1Hash);
      expect(refreshedMeta?.remoteEtag).toBe('etag-uploaded-v2');
      expect(refreshedMeta?.fileSize).toBe(v2Bytes.byteLength);
      expect(refreshedMeta?.chapterCount).toBe(2);
      const refreshedState = await getBookState(v1Hash);
      expect(refreshedState?.percent).toBeLessThan(35);
      expect(refreshedState?.percent).toBeGreaterThan(15);
    });
  });

  it('CloudBrowserView executes readCloudConfigFile, getSyncFileMeta, readSyncFile, and listDirectory at most once across re-renders and store notifications', async () => {
    const remoteConfigBytes = new TextEncoder().encode(
      JSON.stringify({
        schemaVersion: 1,
        booksSubfolder: 'Books',
        metadataCatalog: { enabled: true, lastIndexedAt: 5000, indexedCount: 1 },
        updatedAt: 5000,
      })
    );
    const catalogBytes = new Uint8Array(
      gzipSync(
        new TextEncoder().encode(
          JSON.stringify({
            schemaVersion: 1,
            updatedAt: 5000,
            entries: [
              {
                path: 'Dune.fb2',
                size: 1024,
                lastModified: 4000,
                format: 'fb2',
                title: 'Dune',
                authors: ['Frank Herbert'],
                indexedAt: 5000,
              },
            ],
          })
        )
      )
    );

    let readCloudConfigCalls = 0;
    let getSyncFileMetaCalls = 0;
    let readSyncFileCalls = 0;
    let listDirectoryCalls = 0;

    const baseProviderConfig = {
      sourceId: 'webdav:noloop',
      displayName: 'LoopGuard NAS',
      baseUrl: 'http://localhost:8099/dav',
      booksRootPath: 'Books',
      metadataCatalogEnabled: true,
    };

    const createWrappedProvider = (): BookSourceProvider & SyncProvider => {
      let catPath = '';
      const prov: BookSourceProvider & SyncProvider = {
        sourceId: baseProviderConfig.sourceId,
        providerType: 'webdav',
        displayName: baseProviderConfig.displayName,
        canWrite: true,
        getCatalogSourceIdentity: () => ({
          providerType: 'webdav',
          accountIdOrUrl: baseProviderConfig.baseUrl,
          booksSubfolder: baseProviderConfig.booksRootPath,
        }),
        isAuthenticated: async () => true,
        authenticate: async () => {},
        logout: async () => {},
        listDirectory: async () => {
          listDirectoryCalls += 1;
          return [
            {
              id: 'dune',
              name: 'Dune.fb2',
              relativePath: 'Dune.fb2',
              isFolder: false,
              size: 1024,
              mtime: 4000,
            },
          ];
        },
        getFileMeta: async () => null,
        downloadFileStream: async () => new ReadableStream(),
        readCloudConfigFile: async () => {
          readCloudConfigCalls += 1;
          return remoteConfigBytes;
        },
        getSyncFileMeta: async (p) => {
          getSyncFileMetaCalls += 1;
          if (p === catPath) {
            return { eTag: 'cat-v1', mtime: 5000, size: catalogBytes.byteLength };
          }
          return null;
        },
        readSyncFile: async (p) => {
          readSyncFileCalls += 1;
          if (p === catPath) return catalogBytes;
          return null;
        },
        writeSyncFile: async () => {},
        deleteSyncFile: async () => {},
      };
      catPath = getMetadataCatalogPathForSource(prov);
      return prov;
    };

    const store = new ConnectionStore({ storage: createMemoryKV() });
    store.upsertWebDavConnection(baseProviderConfig);
    setConnectionStoreForTests(store);

    const stableProvider = createWrappedProvider();
    let storeEmissions = 0;
    const unsubStore = store.subscribe(() => {
      storeEmissions += 1;
    });
    const getBookSpy = vi.spyOn(store, 'getBookSourceProvider').mockReturnValue(stableProvider);
    const getSyncSpy = vi.spyOn(store, 'getSyncProvider').mockReturnValue(stableProvider);

    try {
      // 1. Applying identical remote cloud-config.json must not emit redundant state updates
      const cfgResult = await store.applyRemoteCloudConfig('webdav:noloop');
      expect(cfgResult.found).toBe(true);
      expect(storeEmissions).toBe(0);
      readCloudConfigCalls = 0;

      // 2. Render CloudBrowserView and force multiple re-renders (even with cloned sourceProvider objects)
      render(
        h(CloudBrowserView, {
          sourceProvider: stableProvider,
          cachedBooks: [],
          progressIndex: [],
          busy: false,
          onBack: () => {},
          onOpenCloudBook: () => {},
          onCacheOrPinCloudBook: () => {},
        }),
        host
      );
      await vi.waitFor(() => {
        expect(host.querySelector('[data-testid="cloud-file-Dune.fb2"]')).not.toBeNull();
        expect(host.querySelector('[data-testid="cloud-updating-indicator"]')).toBeNull();
        expect(readSyncFileCalls).toBe(1);
      });

      // Re-render multiple times with brand new object references for sourceProvider & callbacks
      for (let i = 0; i < 4; i++) {
        render(
          h(CloudBrowserView, {
            sourceProvider: createWrappedProvider(),
            cachedBooks: [],
            progressIndex: [],
            busy: false,
            onBack: () => {},
            onOpenCloudBook: () => {},
            onCacheOrPinCloudBook: () => {},
          }),
          host
        );
        await new Promise((r) => setTimeout(r, 15));
      }

      expect(readCloudConfigCalls).toBeLessThanOrEqual(1);
      expect(getSyncFileMetaCalls).toBeLessThanOrEqual(1);
      expect(readSyncFileCalls).toBeLessThanOrEqual(1);
      expect(listDirectoryCalls).toBeLessThanOrEqual(1);
      expect(storeEmissions).toBe(0);
    } finally {
      unsubStore();
      getBookSpy.mockRestore();
      getSyncSpy.mockRestore();
    }
  });

  it('MetadataCatalogScanControl persists read-only source catalog to active SyncProvider or local-only IndexedDB with notice', async () => {
    const sampleFb2 = new TextEncoder().encode(
      `<?xml version="1.0" encoding="utf-8"?><FictionBook><description><title-info><book-title>Shared Volume</book-title><author><first-name>Ada</first-name><last-name>Lovelace</last-name></author></title-info></description><body><section><p>Text</p></section></body></FictionBook>`
    );
    const roWrites: string[] = [];
    const roProvider: BookSourceProvider & SyncProvider = {
      sourceId: 'webdav:ro-ui',
      providerType: 'webdav',
      displayName: 'RO UI NAS',
      canWrite: false,
      getCatalogSourceIdentity: () => ({
        providerType: 'webdav',
        accountIdOrUrl: 'http://ro-ui.example/dav',
        booksSubfolder: '',
      }),
      isAuthenticated: async () => true,
      authenticate: async () => {},
      logout: async () => {},
      listDirectory: async () => [
        {
          id: 'sv1',
          name: 'Shared.fb2',
          relativePath: 'Shared.fb2',
          isFolder: false,
          size: sampleFb2.byteLength,
          mtime: 1000,
        },
      ],
      getFileMeta: async () => null,
      downloadFileStream: async () =>
        new ReadableStream({
          start(c) {
            c.enqueue(sampleFb2);
            c.close();
          },
        }),
      readSyncFile: async () => null,
      writeSyncFile: async (p) => {
        roWrites.push(p);
      },
      deleteSyncFile: async () => {},
    };

    const activeSyncFiles = new Map<string, Uint8Array>();
    const fallbackSync: SyncProvider = {
      providerType: 'dropbox',
      displayName: 'Personal Dropbox',
      isAuthenticated: async () => true,
      authenticate: async () => {},
      logout: async () => {},
      readSyncFile: async (p) => activeSyncFiles.get(p) ?? null,
      writeSyncFile: async (p, d) => {
        activeSyncFiles.set(p, new Uint8Array(d));
      },
      deleteSyncFile: async (p) => {
        activeSyncFiles.delete(p);
      },
    };

    // Case A: Active SyncProvider connected -> scans RO source and writes catalog to active SyncProvider
    const statusMsgs: string[] = [];
    render(
      h(MetadataCatalogScanControl, {
        sourceId: roProvider.sourceId,
        sourceProvider: roProvider,
        syncProvider: roProvider,
        fallbackSyncProvider: fallbackSync,
        onStatusMessage: (m) => statusMsgs.push(m),
      }),
      host
    );

    (
      host.querySelector('[data-testid="scan-catalog-btn-webdav:ro-ui"]') as HTMLButtonElement
    ).click();
    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="confirm-dialog-confirm"]')).not.toBeNull();
    });
    (host.querySelector('[data-testid="confirm-dialog-confirm"]') as HTMLButtonElement).click();
    await vi.waitFor(() => {
      expect(statusMsgs.some((m) => m.includes('active sync cloud'))).toBe(true);
    });
    expect(roWrites).toEqual([]);
    expect(activeSyncFiles.has(getMetadataCatalogPathForSource(roProvider))).toBe(true);

    // Case B: No active SyncProvider -> saves locally in IndexedDB and displays clear read-only notice
    await clearFolioDBDataForTests();
    statusMsgs.length = 0;
    render(
      h(MetadataCatalogScanControl, {
        sourceId: roProvider.sourceId,
        sourceProvider: roProvider,
        syncProvider: roProvider,
        fallbackSyncProvider: null,
        onStatusMessage: (m) => statusMsgs.push(m),
      }),
      host
    );

    (
      host.querySelector('[data-testid="scan-catalog-btn-webdav:ro-ui"]') as HTMLButtonElement
    ).click();
    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="confirm-dialog-confirm"]')).not.toBeNull();
    });
    (host.querySelector('[data-testid="confirm-dialog-confirm"]') as HTMLButtonElement).click();
    await vi.waitFor(async () => {
      expect(statusMsgs.some((m) => m.includes('saved locally on this device only'))).toBe(true);
      const localCat = await getLocalMetadataCatalog('webdav:ro-ui');
      expect(localCat?.entries.map((e) => e.title)).toEqual(['Shared Volume']);
    });
  });
});
