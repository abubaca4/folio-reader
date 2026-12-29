import { gzipSync } from 'node:zlib';
import { h, render } from 'preact';
import { describe, expect, it, vi } from 'vitest';
import { createMemoryKV } from '@/storage/tests/memoryKeyValue';
import { clearFolioDBDataForTests, ConnectionStore, setConnectionStoreForTests } from '@/storage';
import type { BookSourceProvider, SyncProvider } from '@/storage/providers';
import { getLocalMetadataCatalog, getMetadataCatalogPathForSource } from '@/sync';
import { bytesStream } from '@/platform/tests/streams';
import { CloudBrowserView } from '@/components/library/CloudBrowserView';
import { MetadataCatalogScanControl } from '@/components/library/MetadataCatalogScanControl';
import { useLibraryHost, confirmAction } from './libraryHarness';

describe('Cloud metadata catalog', () => {
  let host: HTMLDivElement;
  useLibraryHost((mountedHost) => {
    host = mountedHost;
  });

  function createStableCatalogFixture() {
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
    const calls = () => ({
      readCloudConfigCalls,
      getSyncFileMetaCalls,
      readSyncFileCalls,
      listDirectoryCalls,
    });
    const resetConfigCalls = () => {
      readCloudConfigCalls = 0;
    };
    return { calls, resetConfigCalls, baseProviderConfig, createWrappedProvider };
  }
  it('CloudBrowserView executes readCloudConfigFile, getSyncFileMeta, readSyncFile, and listDirectory at most once across re-renders and store notifications', async () => {
    const { calls, resetConfigCalls, baseProviderConfig, createWrappedProvider } =
      createStableCatalogFixture();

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
      resetConfigCalls();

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
        expect(calls().readSyncFileCalls).toBe(1);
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

      expect(calls().readCloudConfigCalls).toBeLessThanOrEqual(1);
      expect(calls().getSyncFileMetaCalls).toBeLessThanOrEqual(1);
      expect(calls().readSyncFileCalls).toBeLessThanOrEqual(1);
      expect(calls().listDirectoryCalls).toBeLessThanOrEqual(1);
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
      downloadFileStream: async () => bytesStream(sampleFb2),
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
    async function scanCatalog(fallbackSyncProvider: SyncProvider | null) {
      render(
        h(MetadataCatalogScanControl, {
          sourceId: roProvider.sourceId,
          sourceProvider: roProvider,
          syncProvider: roProvider,
          fallbackSyncProvider,
          onStatusMessage: (m) => statusMsgs.push(m),
        }),
        host
      );
      host
        .querySelector<HTMLButtonElement>('[data-testid="scan-catalog-btn-webdav:ro-ui"]')!
        .click();
      await confirmAction(host);
    }

    await scanCatalog(fallbackSync);
    await vi.waitFor(() => {
      expect(statusMsgs.some((m) => m.includes('active sync cloud'))).toBe(true);
    });
    expect(roWrites).toEqual([]);
    expect(activeSyncFiles.has(getMetadataCatalogPathForSource(roProvider))).toBe(true);

    // Case B: No active SyncProvider -> saves locally in IndexedDB and displays clear read-only notice
    await clearFolioDBDataForTests();
    statusMsgs.length = 0;
    await scanCatalog(null);
    await vi.waitFor(async () => {
      expect(statusMsgs.some((m) => m.includes('saved locally on this device only'))).toBe(true);
      const localCat = await getLocalMetadataCatalog('webdav:ro-ui');
      expect(localCat?.entries.map((e) => e.title)).toEqual(['Shared Volume']);
    });
  });
});
