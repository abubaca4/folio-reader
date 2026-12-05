import 'fake-indexeddb/auto';
import { gzipSync, gunzipSync } from 'node:zlib';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { h, render } from 'preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setPlatformFileStore } from '@/platform';
import type { HeavyComputeAdapter, LocalFileStore } from '@/platform/types';
import {
  clearPersistedSyncCache,
  clearSyncQueue,
  ConnectionStore,
  type DropboxKeyValueStorage,
  getBookMetadata,
  getBookState,
  getConnectionStore,
  putBookMetadata,
  putBookState,
  putPersistedSyncRecent,
  resetConnectionStoreForTests,
  resetFolioDBForTests,
  setConnectionStoreForTests,
} from '@/storage';
import type { BookSourceProvider, CloudFileEntry, SyncProvider } from '@/storage/providers';
import { DropboxProvider } from '@/storage/dropbox/DropboxProvider';
import {
  configureCloudSyncEngine,
  type ProgressIndexEntry,
  RECENT_BOOKS_PATH,
  resetCloudSyncEngineForTests,
  type SourceCatalogFile,
} from '@/sync';
import type { BookMetadata } from '@/types/book';
import { CloudBrowserView } from './library/CloudBrowserView';
import { LibraryView } from './LibraryView';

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

  beforeEach(async () => {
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

  it('renders recent-first rows (cached green badge + cloud source icon), tap-to-open, pin icon, and context menu actions', async () => {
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
    await new Promise((r) => setTimeout(r, 60));

    // Slim cache bar + Recent Books header + both local cached and cloud-only rows present
    expect(host.querySelector('[data-testid="storage-quota"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="book-row-local-dune"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="book-row-cloud:bk_cloud_only"]')).not.toBeNull();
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
      host.querySelector(
        '[data-testid="book-row-cloud:bk_cloud_only"] .book-cover-placeholder'
      )?.textContent?.trim()
    ).toBe('EPUB');

    // No separate "Open" or "Delete" text buttons on rows
    const rowButtons = Array.from(
      host.querySelectorAll('[data-testid="book-row-local-dune"] button')
    ).map((b) => b.textContent?.trim());
    expect(rowButtons).not.toContain('Open');
    expect(rowButtons).not.toContain('Delete');

    // Pin icon button toggles pinned state cleanly without navigating
    const pinBtn = host.querySelector('[data-testid="pin-btn-local-dune"]') as HTMLButtonElement;
    pinBtn.click();
    await new Promise((r) => setTimeout(r, 40));
    expect((await getBookMetadata('local-dune'))?.isPinned).toBe(true);
    expect(window.location.hash).toBe('#/library');

    // Context menu -> Remove from cache deletes cached metadata but preserves BookStateRecord
    (host.querySelector('[data-testid="context-btn-local-dune"]') as HTMLButtonElement).click();
    await new Promise((r) => setTimeout(r, 20));
    expect(host.querySelector('[data-testid="book-context-menu"]')).not.toBeNull();

    (host.querySelector('[data-testid="ctx-remove-cache"]') as HTMLButtonElement).click();
    await new Promise((r) => setTimeout(r, 40));
    expect(await getBookMetadata('local-dune')).toBeUndefined();
    expect(await getBookState('local-dune')).toBeDefined();

    // Tap-to-open directly navigates to Reader for a cached book
    await putBookMetadata(makeBook({ pathHash: 'tap-open-book', title: 'Solaris', lastOpenedAt: 9500 }));
    render(null, host);
    render(h(LibraryView, {}), host);
    await new Promise((r) => setTimeout(r, 50));
    (host.querySelector('[data-testid="book-row-tap-open-book"]') as HTMLElement).click();
    await new Promise((r) => setTimeout(r, 20));
    expect(window.location.hash).toBe('#/reader/tap-open-book');

    // Re-open Library and verify Remove from history removes cache AND BookStateRecord
    window.location.hash = '#/library';
    await putBookState({ pathHash: 'tap-open-book', updatedAt: 9500, percent: 15 });
    render(null, host);
    render(h(LibraryView, {}), host);
    await new Promise((r) => setTimeout(r, 50));
    (host.querySelector('[data-testid="context-btn-tap-open-book"]') as HTMLButtonElement).click();
    await new Promise((r) => setTimeout(r, 20));
    (host.querySelector('[data-testid="ctx-remove-history"]') as HTMLButtonElement).click();
    await new Promise((r) => setTimeout(r, 50));
    expect(await getBookMetadata('tap-open-book')).toBeUndefined();
    expect(await getBookState('tap-open-book')).toBeUndefined();
  });

  it('opens Library Side Drawer with Open from file/cloud, ZIP codepage, and capability badges', async () => {
    const store = getConnectionStore();
    store.upsertDropboxConnection({
      sourceId: 'dropbox:default',
      displayName: 'Personal Dropbox',
      appKey: 'public-key-123',
      booksSubfolder: '',
    });

    render(h(LibraryView, {}), host);
    await new Promise((r) => setTimeout(r, 40));

    (host.querySelector('[data-testid="library-menu-btn"]') as HTMLButtonElement).click();
    await new Promise((r) => setTimeout(r, 30));

    const drawer = host.querySelector('[data-testid="library-side-drawer"]');
    expect(drawer).not.toBeNull();
    expect(drawer?.querySelector('[data-testid="drawer-open-file"]')).not.toBeNull();
    expect(drawer?.querySelector('[data-testid="drawer-open-cloud"]')).not.toBeNull();
    expect(drawer?.querySelector('[data-testid="drawer-zip-codepage"]')).not.toBeNull();
    const connBtn = drawer?.querySelector('[data-testid="drawer-open-connections"]') as HTMLButtonElement;
    expect(connBtn).not.toBeNull();
    expect(drawer?.querySelector('[data-testid="provider-capabilities-list"]')).toBeNull();

    // Clicking Cloud Connections opens dedicated responsive modal with capability badges
    connBtn.click();
    await new Promise((r) => setTimeout(r, 30));
    const modal = host.querySelector('[data-testid="cloud-connections-modal"]');
    expect(modal).not.toBeNull();
    expect(modal?.textContent).toContain('Books + Sync');
    expect(modal?.textContent).toContain('Sync only');
  });

  it('browses cached catalog-<sourceId>.json.gz in CloudBrowserView with download-free % and manual Refresh Catalog', async () => {
    const syncFiles = new Map<string, Uint8Array>();
    const initialCatalog: SourceCatalogFile = {
      sourceId: 'dropbox:main',
      providerType: 'dropbox',
      generatedAt: 1000,
      entries: [
        {
          id: 'id:1',
          name: 'RenamedCopy.epub',
          relativePath: 'SciFi/RenamedCopy.epub',
          size: 50000,
          mtime: 2000,
          providerHash: 'dbx-provider-hash-match',
        },
      ],
    };
    syncFiles.set(
      'catalog-dropbox_main.json.gz',
      new Uint8Array(gzipSync(new TextEncoder().encode(JSON.stringify(initialCatalog))))
    );

    const progressIndex: ProgressIndexEntry[] = [
      {
        bookId: 'bk_sw',
        contentHash: 'content-sw',
        pathSuffix: 'old/original.epub',
        fileName: 'original.epub',
        providerHashes: { dropbox: 'dbx-provider-hash-match' },
        title: 'SW vs WH40K',
        p: 48.2,
        t: 5000,
      },
    ];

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

    const downloadSpy = vi.fn(async () => {
      throw new Error('Should not download during folder browse');
    });
    const listSpy = vi.fn<BookSourceProvider['listDirectory']>(async () => [
      {
        id: 'id:2',
        name: 'FreshFromCloud.fb2',
        relativePath: 'FreshFromCloud.fb2',
        isFolder: false,
        size: 12000,
        mtime: 3000,
      } satisfies CloudFileEntry,
    ]);

    const sourceProvider: BookSourceProvider = {
      sourceId: 'dropbox:main',
      providerType: 'dropbox',
      displayName: 'Main Dropbox',
      async isAuthenticated() {
        return true;
      },
      async authenticate() {},
      async logout() {},
      listDirectory: listSpy,
      async getFileMeta() {
        return null;
      },
      downloadFileStream: downloadSpy,
    };

    const engine = configureCloudSyncEngine({
      getSyncProvider: () => syncProvider,
      getBookSourceProvider: () => sourceProvider,
      fileStore: createMemoryFileStore(),
      compute: nodeCompute,
    });

    render(
      h(CloudBrowserView, {
        sourceProvider,
        syncEngine: engine,
        cachedBooks: [],
        progressIndex,
        busy: false,
        onBack: () => {},
        onOpenCloudBook: () => {},
        onCacheOrPinCloudBook: () => {},
        onCatalogRefreshed: () => {},
      }),
      host
    );

    await new Promise((r) => setTimeout(r, 50));

    // Cached catalog avoids live listDirectory calls completely on open.
    expect(listSpy).not.toHaveBeenCalled();
    expect(downloadSpy).not.toHaveBeenCalled();

    // Navigate into SciFi folder -> shows download-free % matched by providerHash!
    (host.querySelector('[data-testid="cloud-folder-SciFi"]') as HTMLElement).click();
    await new Promise((r) => setTimeout(r, 20));
    expect(host.querySelector('[data-testid="cloud-progress-RenamedCopy.epub"]')?.textContent).toBe(
      '48.2%'
    );

    // Click manual Refresh Catalog -> triggers listDirectory and updates catalog.
    (host.querySelector('[data-testid="refresh-catalog-btn"]') as HTMLButtonElement).click();
    await new Promise((r) => setTimeout(r, 50));
    expect(listSpy).toHaveBeenCalledTimes(1);
    expect(syncFiles.has('catalog-dropbox_main.json.gz')).toBe(true);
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
    syncFiles.set(
      RECENT_BOOKS_PATH,
      new TextEncoder().encode(
        JSON.stringify({
          updatedAt: 9000,
          items: [
            {
              bookId: 'bk_hobbit',
              sourceId: 'dropbox:deviceA',
              sourceUri: 'alex@dropbox:/cloud/dropbox:deviceA/Fantasy/The Hobbit.fb2',
              relativePath: 'cloud/dropbox:deviceA/Fantasy/The Hobbit.fb2',
              fileName: 'The Hobbit.fb2',
              title: 'The Hobbit',
              author: 'J.R.R. Tolkien',
              percent: 42.5,
              lastOpenedAt: 9000,
            },
          ],
        })
      )
    );

    let releaseRecentRead!: () => void;
    const recentReadGate = new Promise<void>((resolveGate) => {
      releaseRecentRead = resolveGate;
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
        if (p === RECENT_BOOKS_PATH) {
          await recentReadGate;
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
          accountLabel: 'alex',
        }),
      ],
    ]);
    const realDbxProvider = new DropboxProvider({
      sourceId: 'dropbox:deviceB',
      appKey: 'public-key-123',
      displayName: 'Personal Dropbox',
      accountLabel: 'alex',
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
        getBookSourceProvider: (id) => store.getBookSourceProvider(id),
        fileStore,
        compute: nodeCompute,
        now: () => 12_000,
      });

      render(h(LibraryView, {}), host);
      await new Promise((r) => setTimeout(r, 30));

      // Open drawer and click Sync Now
      (host.querySelector('[data-testid="library-menu-btn"]') as HTMLButtonElement).click();
      await new Promise((r) => setTimeout(r, 20));
      const syncBtn = host.querySelector('[data-testid="drawer-sync-now"]') as HTMLButtonElement;
      expect(syncBtn).not.toBeNull();
      syncBtn.click();
      await new Promise((r) => setTimeout(r, 20));

      // Active loading / spinning state while sync is running
      expect(syncBtn.disabled).toBe(true);
      expect(syncBtn.textContent).toContain('Syncing');
      expect(syncBtn.querySelector('svg')?.className).toContain('icon-spin');

      releaseRecentRead();
      await new Promise((r) => setTimeout(r, 60));

      expect(syncBtn.disabled).toBe(false);
      expect(host.querySelector('[data-testid="library-toast"]')?.textContent).toContain(
        'Synced: uploaded 0, updated 1'
      );

      // Remote Recent item is now visible in Library and tapping it downloads clean case-preserving path!
      const hobbitRow = host.querySelector('[data-testid="book-row-cloud:bk_hobbit"]') as HTMLElement;
      expect(hobbitRow).not.toBeNull();
      hobbitRow.click();
      await new Promise((r) => setTimeout(r, 80));

      expect(dropboxDownloadPaths).toEqual(['/Fantasy/The Hobbit.fb2']);
      expect(dropboxDownloadPaths[0]).not.toContain('cloud/dropbox:');
    } finally {
      listProvidersSpy.mockRestore();
      getProviderSpy.mockRestore();
    }

    // Verify CloudConnectionsModal mobile responsive stacking rules exist in app.css
    const cssText = readFileSync(resolve(process.cwd(), 'src/styles/app.css'), 'utf8');
    expect(cssText).toMatch(/@media\s*\(max-width:\s*640px\)[\s\S]*\.cloud-conn-toolbar[\s\S]*flex-direction:\s*column/);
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
      },
    ];
    syncFiles.set(
      'progress-index.json.gz',
      new Uint8Array(gzipSync(new TextEncoder().encode(JSON.stringify(idxEntries))))
    );
    syncFiles.set(
      RECENT_BOOKS_PATH,
      new TextEncoder().encode(
        JSON.stringify({
          updatedAt: 9500,
          items: [
            {
              bookId: 'bk_local_cross',
              sourceUri: 'local:/local/Solaris.fb2',
              relativePath: 'local/Solaris.fb2',
              fileName: 'Solaris.fb2',
              title: 'Solaris',
              author: 'Stanislaw Lem',
              percent: 67.5,
              lastOpenedAt: 9500,
            },
          ],
        })
      )
    );
    syncFiles.set(
      'states/bk_local_cross.json',
      new TextEncoder().encode(
        JSON.stringify({
          bookId: 'bk_local_cross',
          updatedAt: 9500,
          percent: 67.5,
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
          sourceUri: 'local:/local/Solaris.fb2',
        })
      )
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
    await new Promise((r) => setTimeout(r, 80));

    const callsAfterFirstMount = readCalls;
    expect(callsAfterFirstMount).toBeGreaterThan(0);

    // Remounting immediately within throttle window (20s) does NOT spam background sync calls.
    render(null, host);
    fakeClock = 55_000;
    render(h(LibraryView, {}), host);
    await new Promise((r) => setTimeout(r, 40));
    expect(readCalls).toBe(callsAfterFirstMount);

    // Local-origin uncached row displays distinct local icon (never cloud icon).
    const solarisRow = host.querySelector('[data-testid="book-row-cloud:bk_local_cross"]') as HTMLElement;
    expect(solarisRow).not.toBeNull();
    expect(solarisRow.querySelector('[data-testid="book-status-local"]')).not.toBeNull();
    expect(solarisRow.querySelector('[data-testid="book-status-cloud"]')).toBeNull();

    // Tapping uncached local-origin row opens cross-device prompt instead of error banner.
    solarisRow.click();
    await new Promise((r) => setTimeout(r, 30));
    expect(host.querySelector('[data-testid="parse-error"]')).toBeNull();
    const promptModal = host.querySelector('[data-testid="local-book-prompt-modal"]');
    expect(promptModal).not.toBeNull();
    expect(promptModal?.textContent).toContain('Solaris');
    expect(promptModal?.textContent).toContain('67.5%');

    // Click "Choose file on this device", pick the local file -> relinks & opens at synced 67.5%.
    (host.querySelector('[data-testid="choose-local-file-btn"]') as HTMLButtonElement).click();
    await new Promise((r) => setTimeout(r, 20));

    const fileInput = host.querySelector('[data-testid="file-input"]') as HTMLInputElement;
    const pickedFile = new File([localFb2], 'Solaris.fb2', { type: 'application/xml' });
    Object.defineProperty(fileInput, 'files', {
      configurable: true,
      value: [pickedFile],
    });
    fileInput.dispatchEvent(new Event('change', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 120));

    expect(window.location.hash.startsWith('#/reader/')).toBe(true);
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
      'progress-index.json.gz',
      new Uint8Array(gzipSync(new TextEncoder().encode(JSON.stringify(remoteIndexInitial))))
    );
    syncFiles.set(
      RECENT_BOOKS_PATH,
      new TextEncoder().encode(
        JSON.stringify({
          updatedAt: 8000,
          items: [
            {
              bookId: 'bk_remote_reload',
              sourceId: 'dropbox:main',
              sourceUri: 'alex@dropbox:/books/hyperion.epub',
              relativePath: 'books/hyperion.epub',
              fileName: 'hyperion.epub',
              title: 'Hyperion',
              author: 'Dan Simmons',
              percent: 33.3,
              lastOpenedAt: 8000,
            },
          ],
        })
      )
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
    await new Promise((r) => setTimeout(r, 50));

    expect(host.querySelector('[data-testid="book-row-local-reload-1"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="book-row-cloud:bk_remote_reload"]')).not.toBeNull();

    // 3. Simulate reload with an async-hydrating ConnectionStore + child mounting BEFORE App configures engine.
    render(null, host);
    resetCloudSyncEngineForTests();
    resetConnectionStoreForTests();

    // Add a second remote book on cloud that hasn't been cached locally yet.
    syncFiles.set(
      RECENT_BOOKS_PATH,
      new TextEncoder().encode(
        JSON.stringify({
          updatedAt: 9900,
          items: [
            {
              bookId: 'bk_remote_hydrated',
              sourceId: 'dropbox:main',
              sourceUri: 'alex@dropbox:/books/anathem.fb2',
              relativePath: 'books/anathem.fb2',
              fileName: 'anathem.fb2',
              title: 'Anathem',
              author: 'Neal Stephenson',
              percent: 51.0,
              lastOpenedAt: 9900,
            },
            {
              bookId: 'bk_remote_reload',
              sourceId: 'dropbox:main',
              sourceUri: 'alex@dropbox:/books/hyperion.epub',
              relativePath: 'books/hyperion.epub',
              fileName: 'hyperion.epub',
              title: 'Hyperion',
              author: 'Dan Simmons',
              percent: 33.3,
              lastOpenedAt: 8000,
            },
          ],
        })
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
    const hydratingStore = new ConnectionStore({
      storage: kvStorage,
      sessionStorage: kvStorage,
      hydrate: async () => {
        await new Promise((r) => setTimeout(r, 25));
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
    await new Promise((r) => setTimeout(r, 15));

    // Parent App configures engine after LibraryView mounted, hooking sync provider from hydratingStore
    const reloadedEngine = configureCloudSyncEngine({
      getSyncProvider: () =>
        hydratingStore.getActiveSyncSourceId() ? syncProvider : null,
      fileStore: createMemoryFileStore(),
      compute: nodeCompute,
      now: () => 60_000,
    });
    const syncUpdatedEvents: number[] = [];
    const unsubUpdated = reloadedEngine.onSyncUpdated((ev) => {
      syncUpdatedEvents.push(ev.pulledBooks);
    });

    // Wait for async hydration + auto-sync + reactive LibraryView refresh without manual Sync click!
    await new Promise((r) => setTimeout(r, 90));
    unsubUpdated();

    expect(syncUpdatedEvents.length).toBeGreaterThan(0);
    expect(host.querySelector('[data-testid="book-row-cloud:bk_remote_hydrated"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="book-row-cloud:bk_remote_reload"]')).not.toBeNull();
  });

  it('renders 650+ Recent books incrementally in batches of 40 via IntersectionObserver with lazy cover attributes', async () => {
    const entries = Array.from({ length: 650 }, (_, i) => ({
      bookId: `bk_bulk_${i}`,
      sourceUri: `alex@dropbox:/books/book_${i}.epub`,
      relativePath: `books/book_${i}.epub`,
      fileName: `book_${i}.epub`,
      title: `Bulk Book ${i}`,
      author: 'Bulk Author',
      percent: (i % 100),
      lastOpenedAt: 100_000 + i,
    }));
    await putPersistedSyncRecent(entries.reverse());

    let observerCallback: ((entries: Array<{ isIntersecting: boolean }>) => void) | null = null;
    const origIO = globalThis.IntersectionObserver;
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

    try {
      render(h(LibraryView, {}), host);
      await new Promise((r) => setTimeout(r, 60));

      const initialRows = host.querySelectorAll('[data-testid="cached-books-list"] > li');
      expect(initialRows.length).toBe(40);
      expect(host.querySelector('[data-testid="library-scroll-sentinel"]')).not.toBeNull();
      expect(observerCallback).not.toBeNull();

      // Intersecting bottom sentinel renders next batch of 40 (80 total)
      observerCallback!([{ isIntersecting: true }]);
      await new Promise((r) => setTimeout(r, 30));
      expect(host.querySelectorAll('[data-testid="cached-books-list"] > li').length).toBe(80);
      expect(host.querySelector('[data-testid="library-scroll-sentinel"]')).not.toBeNull();
    } finally {
      if (origIO) {
        vi.stubGlobal('IntersectionObserver', origIO);
      } else {
        vi.unstubAllGlobals();
      }
    }
  });

  it('displays unsupported-format stub entries cleanly and shows toast without error when clicked', async () => {
    await putPersistedSyncRecent([
      {
        bookId: 'bk_stub_docx',
        sourceUri: 'local:/Docs/отчёт.docx',
        relativePath: 'Docs/отчёт.docx',
        fileName: 'отчёт.docx',
        format: 'docx',
        title: 'отчёт',
        percent: 38.4,
        lastOpenedAt: 50_000,
      },
    ]);

    render(h(LibraryView, {}), host);
    await new Promise((r) => setTimeout(r, 50));

    const stubRow = host.querySelector('[data-testid="book-row-cloud:bk_stub_docx"]') as HTMLElement;
    expect(stubRow).not.toBeNull();
    expect(stubRow.querySelector('.book-cover-placeholder')?.textContent?.trim()).toBe('DOCX');
    expect(stubRow.textContent).toContain('38.4%');

    stubRow.click();
    await new Promise((r) => setTimeout(r, 30));

    expect(host.querySelector('[data-testid="parse-error"]')).toBeNull();
    expect(host.querySelector('[data-testid="local-book-prompt-modal"]')).toBeNull();
    expect(host.querySelector('[data-testid="library-toast"]')?.textContent).toContain('.docx');
  });
});
