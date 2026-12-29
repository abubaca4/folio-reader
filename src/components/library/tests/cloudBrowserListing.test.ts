import { h, render } from 'preact';
import { describe, expect, it, vi } from 'vitest';
import { createMemoryKV } from '@/storage/tests/memoryKeyValue';
import {
  CloudStorageError,
  ConnectionStore,
  getCachedDirectoryListing,
  putCachedDirectoryListing,
  setConnectionStoreForTests,
} from '@/storage';
import type { BookSourceProvider, CloudFileEntry } from '@/storage/providers';
import { type ProgressIndexEntry } from '@/sync';
import {
  readSavedCloudSort,
  readSavedCloudViewMode,
  sortCloudEntries,
} from '@/components/library/CloudBrowserView';
import { LibraryView } from '@/components/LibraryView';
import { useLibraryHost, renderCloudBrowser } from './libraryHarness';

describe('Cloud browser listing', () => {
  let host: HTMLDivElement;
  useLibraryHost((mountedHost) => {
    host = mountedHost;
  });

  async function seedDirectoryCache() {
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
  }

  async function mountStaleDirectory() {
    await seedDirectoryCache();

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

    renderCloudBrowser(host, sourceProvider, { progressIndex });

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
  }

  it('updates stale listings, finds cached search results, and evicts missing folders', async () => {
    await mountStaleDirectory();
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

    // 6. Opening folder that returns 404 NOT_FOUND immediately evicts both 'SciFi' and nested child 'SciFi/OldSub'
    (host.querySelector('[data-testid="cloud-folder-SciFi"]') as HTMLElement).click();
    await vi.waitFor(async () => {
      expect(host.querySelector('[data-testid="cloud-browser-error"]')).not.toBeNull();
      expect(await getCachedDirectoryListing('webdav:nas', 'SciFi')).toBeNull();
      expect(await getCachedDirectoryListing('webdav:nas', 'SciFi/OldSub')).toBeNull();
    });
    expect(await getCachedDirectoryListing('webdav:nas', '')).not.toBeNull();
  });

  it('persists Explorer view modes and sorting', async () => {
    await mountStaleDirectory();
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

  it('LibraryView renders horizontal Quick Sources strip above Recent books and CloudBrowserView steps up parent folders on ← & popstate', async () => {
    const store = new ConnectionStore({ storage: createMemoryKV() });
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
});
