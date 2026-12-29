import { gzipSync } from 'node:zlib';
import { h, render } from 'preact';
import { describe, expect, it, vi } from 'vitest';
import { setPlatformFileStore } from '@/platform';
import { createMemoryFileStore } from '@/platform/tests/memoryFileStore';
import { nodeCompute } from '@/platform/tests/nodePlatform';
import { readAppStyles } from '@/styles/tests/readAppStyles';
import {
  ConnectionStore,
  type DropboxKeyValueStorage,
  getBookState,
  getConnectionStore,
  putBookMetadata,
  putBookState,
  resetConnectionStoreForTests,
  resetFolioDBForTests,
  setConnectionStoreForTests,
} from '@/storage';
import type { SyncProvider } from '@/storage/providers';
import { DropboxProvider } from '@/storage/dropbox/DropboxProvider';
import {
  configureCloudSyncEngine,
  PROGRESS_INDEX_PATH,
  type ProgressIndexEntry,
  resetCloudSyncEngineForTests,
} from '@/sync';
import { LibraryView } from '@/components/LibraryView';
import {
  useLibraryHost,
  createMockSyncProvider,
  makeBook,
  renderAndOpenLibraryDrawer,
} from './libraryHarness';

describe('Library sync', () => {
  let host: HTMLDivElement;
  useLibraryHost((mountedHost) => {
    host = mountedHost;
  });

  function createDownloadProvider(dropboxDownloadPaths: string[]) {
    const sampleFb2 = `<?xml version="1.0" encoding="utf-8"?>
<FictionBook xmlns="http://www.gribuser.ru/xml/fictionbook/2.0">
  <description><title-info>
    <author><first-name>J.R.R.</first-name><last-name>Tolkien</last-name></author>
    <book-title>The Hobbit</book-title>
  </title-info></description>
  <body><section><title><p>An Unexpected Party</p></title><p>In a hole in the ground.</p></section></body>
</FictionBook>`;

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
    return new DropboxProvider({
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
  }

  it('opens Library Side Drawer with Open from file/cloud, ZIP codepage, and capability badges', async () => {
    const store = getConnectionStore();
    store.upsertDropboxConnection({
      sourceId: 'dropbox:default',
      displayName: 'Personal Dropbox',
      appKey: 'public-key-123',
      booksSubfolder: '',
    });

    await renderAndOpenLibraryDrawer(host);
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

  it('shows spinning drawer Sync feedback + toast, pulls remote items, and downloads clean case-preserving Dropbox path across devices', async () => {
    const fileStore = createMemoryFileStore();
    setPlatformFileStore(fileStore);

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
    const realDbxProvider = createDownloadProvider(dropboxDownloadPaths);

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

      await renderAndOpenLibraryDrawer(host);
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

    const cssText = readAppStyles();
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
    expect(
      solarisRow.querySelector('.recent-book-source > [data-testid="book-status-local"]')
    ).not.toBeNull();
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

    const syncProvider = createMockSyncProvider(syncFiles);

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
});
