import { h, render } from 'preact';
import { describe, expect, it, vi } from 'vitest';
import { createMemoryKV } from '@/storage/tests/memoryKeyValue';
import {
  ConnectionStore,
  getCachedDirectoryListing,
  putCachedDirectoryListing,
  setConnectionStoreForTests,
} from '@/storage';
import type { BookSourceProvider } from '@/storage/providers';
import { saveLocalMetadataCatalog } from '@/sync';
import { CloudBrowserView, SEARCH_CACHE_TTL_MS } from '@/components/library/CloudBrowserView';
import { useLibraryHost, mockOfflineWebDav, renderCloudBrowser } from './libraryHarness';

describe('Cloud browser search', () => {
  let host: HTMLDivElement;
  useLibraryHost((mountedHost) => {
    host = mountedHost;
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

    renderCloudBrowser(host, provider);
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

  it('CloudBrowserView runs cancellable BFS across uncached/stale subfolders with Refresh TTL bypass', async () => {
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

    renderCloudBrowser(host, provider);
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
  });

  it('stops a directory crawl and keeps matches already found', async () => {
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

  it('CloudBrowserView separates filename vs "By metadata" search mode and slices results incrementally at 60 items', async () => {
    mockOfflineWebDav();
    const store = new ConnectionStore({ storage: createMemoryKV() });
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
});
