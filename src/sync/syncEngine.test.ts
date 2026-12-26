import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { gunzipSync, gzipSync } from 'node:zlib';
import { putChaptersBatch } from '@/storage/db';
import { recallPdfPassword, rememberPdfPassword } from '@/parsers/pdfPassword';
import { setPlatformFileStore } from '@/platform';
import type { HeavyComputeAdapter, LocalFileStore } from '@/platform/types';
import {
  applyRemoteSyncedSettings,
  clearFolioDBDataForTests,
  CacheManager,
  clearSyncQueue,
  CloudStorageError,
  ConnectionStore,
  deleteBookContentData,
  deleteBookState,
  deleteCustomAsset,
  getBookMetadata,
  getBookState,
  getCachedDirectoryListing,
  getCoverThumbnail,
  getCustomAsset,
  getCustomAssetRaw,
  getPersistedProgressIndex,
  getPersistedTombstones,
  getSyncBackendBaseline,
  importCustomFontFile,
  listBooks,
  listCachedDirectoriesForAccount,
  listCustomAssets,
  listSyncQueue,
  loadDeviceSettings,
  loadSyncedSettings,
  putBookMetadata,
  putCoverThumbnail,
  putBookState,
  putCachedDirectoryListing,
  putCustomAsset,
  putPersistedProgressIndex,
  putSyncBackendBaseline,
  evictDirectoryCachePrefix,
  purgeAccountDirectoryCache,
  resetAllSettingsToDefaults,
  resetFolioDBForTests,
  resetSettingsMemoryFallbackForTests,
  saveDeviceSettings,
  saveSyncedSettings,
  setSyncedSettingsUpdatedAt,
} from '@/storage';
import { computeCatalogSourceKey, serializeCloudConfigJson } from '@/storage/cloudConfig';
import type { CloudFileEntry, DropboxKeyValueStorage } from '@/storage';
import type { BookSourceProvider, SyncProvider } from '@/storage/providers';
import type { BookMetadata } from '@/types/book';
import {
  computeSampledContentHash,
  findProgressTextEncoding,
  type ProgressIndexEntry,
} from './bookIdentity';
import {
  isNewerBookEdition,
  recalculateBookStateAfterReplace,
  upsertLocalProgressIndexForBook,
} from './localHistory';
import {
  ASSETS_MANIFEST_PATH,
  mergeAssetManifests,
  syncCustomAssetsWithProvider,
  type SyncedAssetManifestEntry,
} from './assetSync';
import {
  CloudSyncEngine,
  type DeletionTombstones,
  PROGRESS_INDEX_PATH,
  type RemoteProgressIndexFile,
  type RemoteSettingsFile,
  SYNC_SETTINGS_PATH,
} from './syncEngine';
import { openOrCacheCloudBook } from './cloudBookLoader';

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
      for (const chunk of chunks) {
        merged.set(chunk, offset);
        offset += chunk.byteLength;
      }
      files.set(key, merged);
      return total;
    },
    async writeBytes(key, data) {
      files.set(key, new Uint8Array(data));
    },
    async getFile(key) {
      const data = files.get(key);
      if (!data) return null;
      const copy = new Uint8Array(data.byteLength);
      copy.set(data);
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

function createMemorySyncProvider(authenticated = true): SyncProvider & {
  files: Map<string, Uint8Array>;
  failNetwork: boolean;
} {
  const files = new Map<string, Uint8Array>();
  return {
    providerType: 'dropbox',
    displayName: 'Mock Dropbox Sync',
    files,
    failNetwork: false,
    async isAuthenticated() {
      return authenticated;
    },
    async authenticate() {},
    async logout() {},
    async readSyncFile(relativePath) {
      if (this.failNetwork) throw new TypeError('Failed to fetch');
      const val = files.get(relativePath);
      return val ? new Uint8Array(val) : null;
    },
    async writeSyncFile(relativePath, data) {
      if (this.failNetwork) throw new TypeError('Failed to fetch');
      files.set(relativePath, new Uint8Array(data));
    },
    async deleteSyncFile(relativePath) {
      if (this.failNetwork) throw new TypeError('Failed to fetch');
      files.delete(relativePath);
    },
  };
}

function withCreateOnlyHistory(provider = createMemorySyncProvider()) {
  provider.readVersionedSyncFile = async (path) => ({
    data: await provider.readSyncFile(path),
    version: provider.files.has(path) ? 'existing' : null,
  });
  provider.writeVersionedSyncFile = async (path, data, expected) => {
    if (expected !== null || provider.files.has(path))
      throw new CloudStorageError({ code: 'CONFLICT', providerType: provider.providerType });
    provider.files.set(path, data);
  };
  return provider;
}

function makeBook(overrides: Partial<BookMetadata> = {}): BookMetadata {
  return {
    pathHash: 'hash-book-1',
    relativePath: 'BOOKS/Dune.epub',
    fileName: 'Dune.epub',
    format: 'epub',
    title: 'Dune',
    authors: ['Frank Herbert'],
    genres: ['sci-fi'],
    chapterCount: 5,
    totalChars: 20_000,
    fileSize: 4096,
    parserVersion: 1,
    isPinned: true,
    lastOpenedAt: 5000,
    addedAt: 1000,
    opfsKey: 'raw_book_1',
    sourceId: 'dropbox:default',
    sourceUri: 'alex@dropbox:/BOOKS/Dune.epub',
    providerHash: 'dbx-provider-hash-1',
    remoteEtag: 'rev-1',
    remoteSize: 4096,
    remoteMtime: 5000,
    toc: [],
    ...overrides,
  };
}

describe('ConnectionStore & OAuth PKCE callback', () => {
  beforeEach(() => window.history.replaceState(null, '', '/'));

  it('registers multiple sources and restores the app route after the Dropbox callback', async () => {
    const fetchMock = vi.fn<typeof fetch>(
      async () =>
        new Response(
          JSON.stringify({
            access_token: 'tok-access',
            refresh_token: 'tok-refresh',
            expires_in: 14400,
            account_id: 'dbid:ALEX123456',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
    );

    const store = new ConnectionStore({
      storage: createMemoryKV(),
      sessionStorage: createMemoryKV(),
      providerFactoryOptions: {
        fetchFn: fetchMock,
        tokenStorage: createMemoryKV(),
        pkceStorage: createMemoryKV(),
        now: () => 1_000_000,
      },
    });

    // Multi-account support
    store.upsertDropboxConnection({
      sourceId: 'dropbox:work',
      displayName: 'Work Dropbox',
      appKey: 'key-work',
      booksSubfolder: 'WorkBooks',
    });

    window.history.replaceState(null, '', '#/settings');
    const authReq = await store.createPendingDropboxAuth({
      sourceId: 'dropbox:personal',
      displayName: 'Personal Dropbox',
      appKey: 'key-personal',
      redirectUri: 'https://user.github.io/folio-reader/',
    });
    // Pending sign-in must not appear in the registry until the OAuth
    // callback succeeds (an aborted redirect leaves no zombie connection).
    expect(store.getConnection('dropbox:personal')).toBeUndefined();
    expect(store.getBookSourceProviders()).toHaveLength(1);

    const replacedUrls: string[] = [];
    const callbackUrl = `https://user.github.io/folio-reader/?code=pkce_code_99&state=${encodeURIComponent(
      authReq.state
    )}`;
    const result = await store.completeOAuthRedirectCallback(callbackUrl, (next) => {
      replacedUrls.push(next);
    });

    expect(result).toEqual({ handled: true, sourceId: 'dropbox:dbid:ALEX123456' });
    expect(replacedUrls).toEqual(['/folio-reader/#/settings']);
    expect(store.getActiveSyncSourceId()).toBe('dropbox:dbid:ALEX123456');
    expect(store.getConnection('dropbox:dbid:ALEX123456')).toMatchObject({
      displayName: 'Personal Dropbox',
      appKey: 'key-personal',
    });
    expect(store.getBookSourceProviders()).toHaveLength(2);
    expect(await store.getBookSourceProvider('dropbox:dbid:ALEX123456')?.isAuthenticated()).toBe(
      true
    );
    expect(store.getActiveSyncProvider()?.providerType).toBe('dropbox');

    // Non-OAuth startup URL returns handled: false without modifying URL.
    expect(
      await store.completeOAuthRedirectCallback('https://user.github.io/folio-reader/#/library')
    ).toEqual({ handled: false });
  });

  it('leaves no Dropbox connection when the sign-in is abandoned or denied', async () => {
    const fetchMock = vi.fn<typeof fetch>(
      async () =>
        new Response(JSON.stringify({ access_token: 'tok', expires_in: 14400 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
    );
    const store = new ConnectionStore({
      storage: createMemoryKV(),
      sessionStorage: createMemoryKV(),
      providerFactoryOptions: {
        fetchFn: fetchMock,
        tokenStorage: createMemoryKV(),
        pkceStorage: createMemoryKV(),
        now: () => 1_000_000,
      },
    });

    window.history.replaceState(null, '', '#/library');
    const pending = await store.createPendingDropboxAuth({
      sourceId: 'dropbox:personal',
      displayName: 'Personal Dropbox',
      appKey: 'key-personal',
      booksSubfolder: 'Books',
    });
    // Redirect has not happened/completed yet (e.g. corporate firewall
    // blocked it): nothing may be persisted to the connection list.
    expect(store.listConnections()).toEqual([]);

    const state = new URL(pending.url).searchParams.get('state')!;
    const replace = vi.fn();
    const outcome = await store.completeOAuthRedirectCallback(
      `http://localhost:5173/?keep=yes&error=access_denied&error_description=user+denied&state=${encodeURIComponent(state)}#/cloud/dropbox%3Aother?path=Books`,
      replace
    );
    expect(outcome.handled).toBe(true);
    expect(outcome.error).toBeTruthy();
    expect(replace).toHaveBeenCalledWith('/?keep=yes#/cloud/dropbox%3Aother?path=Books');
    expect(store.listConnections()).toEqual([]);
    expect(store.getBookSourceProviders()).toEqual([]);
  });

  it('leaves no new Dropbox connection when the code exchange fails', async () => {
    const fetchMock = vi.fn<typeof fetch>(
      async () =>
        new Response('{"error":"invalid_grant"}', {
          status: 400,
          headers: { 'Content-Type': 'application/json' },
        })
    );
    const store = new ConnectionStore({
      storage: createMemoryKV(),
      sessionStorage: createMemoryKV(),
      providerFactoryOptions: {
        fetchFn: fetchMock,
        tokenStorage: createMemoryKV(),
        pkceStorage: createMemoryKV(),
        now: () => 1_000_000,
      },
    });

    const returnHash = '#/cloud/dropbox%3Aother?path=Books%2FSeries';
    window.history.replaceState(null, '', returnHash);
    const pending = await store.createPendingDropboxAuth({
      sourceId: 'dropbox:personal',
      appKey: 'key-personal',
      booksSubfolder: 'Books',
    });
    const state = new URL(pending.url).searchParams.get('state')!;
    const replace = vi.fn();
    const outcome = await store.completeOAuthRedirectCallback(
      `http://localhost:5173/?code=bad_code&state=${encodeURIComponent(state)}`,
      replace
    );
    expect(outcome.handled).toBe(true);
    expect(outcome.error).toBeTruthy();
    expect(replace).toHaveBeenCalledExactlyOnceWith(`/${returnHash}`);
    expect(store.listConnections()).toEqual([]);
  });

  it('records the WebDAV catalog toggle in synced settings and applies pulled flags to the matching connection', async () => {
    resetAllSettingsToDefaults();
    const fetchMock = vi.fn<typeof fetch>(async () => new Response('', { status: 200 }));
    const makeStore = () =>
      new ConnectionStore({
        storage: createMemoryKV(),
        sessionStorage: createMemoryKV(),
        providerFactoryOptions: {
          fetchFn: fetchMock,
          tokenStorage: createMemoryKV(),
          pkceStorage: createMemoryKV(),
          now: () => 5000,
        },
      });
    const sourceKey = computeCatalogSourceKey({
      providerType: 'webdav',
      accountIdOrUrl: 'https://nas.example.com/webdav',
      booksSubfolder: 'Books',
    });

    // Device 1: enabling the catalog records the flag into synced settings
    // (the payload that travels through the active Dropbox sync backend).
    const device1 = makeStore();
    device1.upsertWebDavConnection({
      sourceId: 'webdav:nas',
      baseUrl: 'https://nas.example.com/webdav/',
      booksRootPath: 'Books',
    });
    await device1.setMetadataCatalogEnabled('webdav:nas', true);
    expect(device1.getConnection('webdav:nas')?.metadataCatalogEnabled).toBe(true);
    const payload = loadSyncedSettings();
    expect(payload.metadataCatalogSources?.[sourceKey]).toEqual({ enabled: true, updatedAt: 5000 });

    // Device 2: same WebDAV connection created before the toggle, syncing
    // via Dropbox. Pulling the settings payload + applying flags enables it
    // without opening the WebDAV cloud-config.
    resetAllSettingsToDefaults();
    const device2 = makeStore();
    device2.upsertWebDavConnection({
      sourceId: 'webdav:nas',
      baseUrl: 'https://nas.example.com/webdav/',
      booksRootPath: 'Books',
    });
    expect(device2.getConnection('webdav:nas')?.metadataCatalogEnabled).toBe(false);
    applyRemoteSyncedSettings(payload, 5000);
    device2.applyMetadataCatalogFlags(loadSyncedSettings().metadataCatalogSources);
    expect(device2.getConnection('webdav:nas')?.metadataCatalogEnabled).toBe(true);

    // A later remote disable propagates the same way.
    await device1.setMetadataCatalogEnabled('webdav:nas', false);
    const payload2 = loadSyncedSettings();
    resetAllSettingsToDefaults();
    applyRemoteSyncedSettings(payload2, 5000);
    device2.applyMetadataCatalogFlags(loadSyncedSettings().metadataCatalogSources);
    expect(device2.getConnection('webdav:nas')?.metadataCatalogEnabled).toBe(false);
  });

  it('keeps a WebDAV connection listed when the server password changed (401 everywhere)', async () => {
    const storage = createMemoryKV();
    // Server-side password was rotated: every request with the stored
    // credentials now fails authentication.
    const fetchMock = vi.fn<typeof fetch>(
      async () => new Response('Unauthorized', { status: 401 })
    );
    const factoryOptions = {
      fetchFn: fetchMock,
      tokenStorage: createMemoryKV(),
      pkceStorage: createMemoryKV(),
      now: () => 7000,
    };
    const store = new ConnectionStore({
      storage,
      sessionStorage: createMemoryKV(),
      providerFactoryOptions: factoryOptions,
    });
    store.upsertWebDavConnection({
      sourceId: 'webdav:nas',
      baseUrl: 'https://nas.example.com/webdav',
      booksRootPath: 'Books',
      auth: { type: 'basic', username: 'alice', password: 'old-password' },
    });
    store.setActiveSyncSourceId('webdav:nas');

    const provider = store.getBookSourceProvider('webdav:nas');
    expect(provider).toBeTruthy();
    await expect(provider!.authenticate()).rejects.toBeTruthy();

    const engine = new CloudSyncEngine({
      getSyncProvider: () => store.getSyncProvider('webdav:nas'),
      getActiveSyncSourceId: () => store.getActiveSyncSourceId(),
      getBookSourceProviders: () => store.getBookSourceProviders(),
      now: () => 7000,
    });
    await expect(
      engine.probeSyncBackend(store.getSyncProvider('webdav:nas')!, 'webdav:nas')
    ).rejects.toBeTruthy();

    // Nothing removes or disables the connection on auth failure.
    expect(store.listConnections()).toHaveLength(1);
    expect(store.getConnection('webdav:nas')).toMatchObject({
      providerType: 'webdav',
      enabled: true,
      auth: { type: 'basic', username: 'alice', password: 'old-password' },
    });
    expect(store.getBookSourceProviders()).toHaveLength(1);
    expect(store.getActiveSyncSourceId()).toBe('webdav:nas');

    // And it survives a registry reload (sanitize round-trip).
    const reloaded = new ConnectionStore({
      storage,
      sessionStorage: createMemoryKV(),
      providerFactoryOptions: factoryOptions,
    });
    expect(reloaded.getConnection('webdav:nas')).toMatchObject({
      providerType: 'webdav',
      enabled: true,
    });
    expect(reloaded.getActiveSyncSourceId()).toBe('webdav:nas');
  });

  it('keeps the synced catalog flag when a read-only source opens with an older cloud config', async () => {
    resetAllSettingsToDefaults();
    try {
      const config = (updatedAt: number) =>
        new TextDecoder().decode(
          serializeCloudConfigJson({
            schemaVersion: 1,
            booksSubfolder: 'Books',
            metadataCatalog: { enabled: false },
            updatedAt,
          })
        );
      const fetchFn = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(new Response(config(1_000)))
        .mockResolvedValueOnce(new Response(config(6_000)));
      const store = new ConnectionStore({
        storage: createMemoryKV(),
        providerFactoryOptions: { fetchFn },
      });
      const source = store.upsertWebDavConnection({
        sourceId: 'webdav:read-only',
        baseUrl: 'https://nas.example.com/webdav',
        booksRootPath: 'Books',
        readOnly: true,
      });
      const sourceKey = computeCatalogSourceKey({
        providerType: 'webdav',
        accountIdOrUrl: source.baseUrl,
        booksSubfolder: source.booksRootPath,
      });
      const flags = { [sourceKey]: { enabled: true, updatedAt: 5_000 } };
      applyRemoteSyncedSettings({ metadataCatalogSources: flags }, 5_000);
      store.applyMetadataCatalogFlags(flags);
      expect((await store.applyRemoteCloudConfig(source.sourceId)).found).toBe(true);
      expect(store.getConnection(source.sourceId)?.metadataCatalogEnabled).toBe(true);
      expect(loadSyncedSettings().metadataCatalogSources).toEqual(flags);
      expect((await store.applyRemoteCloudConfig(source.sourceId)).found).toBe(true);
      expect(store.getConnection(source.sourceId)?.metadataCatalogEnabled).toBe(false);
      expect(loadSyncedSettings().metadataCatalogSources?.[sourceKey]).toEqual({
        enabled: false,
        updatedAt: 6_000,
      });
      expect(fetchFn.mock.calls.map(([, init]) => init?.method)).toEqual(['GET', 'GET']);
    } finally {
      resetAllSettingsToDefaults();
    }
  });
});

describe('CloudSyncEngine', () => {
  beforeEach(async () => {
    resetFolioDBForTests();
    resetSettingsMemoryFallbackForTests();
    await clearFolioDBDataForTests();
    await clearSyncQueue();
  });

  it('queues offline dirty state safely in IndexedDB and flushes unified gzipped index with inline anchor and bookmarks when online', async () => {
    const syncProvider = createMemorySyncProvider(true);
    const fileStore = createMemoryFileStore();
    await fileStore.writeBytes('raw_book_1', new Uint8Array([1, 2, 3, 4, 5]));

    const book = makeBook();
    await putBookMetadata(book);
    await putBookState({
      pathHash: book.pathHash,
      updatedAt: 2000,
      percent: 42.5,
      anchor: {
        chapterId: 'ch2',
        chapterIndex: 1,
        blockIndex: 4,
        charOffset: 12,
        contextBefore: 'before text',
        contextAfter: 'after text',
        globalPercent: 42.5,
        updatedAt: 2000,
      },
      bookmarks: [
        {
          id: 'bm1',
          label: 'Mid',
          createdAt: 1999,
          anchor: {
            chapterId: 'ch2',
            chapterIndex: 1,
            blockIndex: 4,
            charOffset: 12,
            contextBefore: 'b',
            contextAfter: 'a',
            globalPercent: 42.5,
            updatedAt: 2000,
          },
        },
      ],
    });

    let online = false;
    let clock = 10_000;
    const engine = new CloudSyncEngine({
      getSyncProvider: () => syncProvider,
      fileStore,
      compute: nodeCompute,
      isOnline: () => online,
      now: () => clock,
    });
    engine.recordSessionBaseUpdatedAt(book.pathHash, 1000);
    await engine.markBookStateDirty(book.pathHash);

    // Offline -> silent no-op and queue remains preserved.
    const offlineRes = await engine.syncNow();
    expect(offlineRes.outcome).toBe('offline');
    expect((await listSyncQueue()).length).toBe(1);
    expect(syncProvider.files.size).toBe(0);

    // Also test network failure mid-flight while browser claims online -> silent offline fallback.
    online = true;
    syncProvider.failNetwork = true;
    const networkErrRes = await engine.syncNow();
    expect(networkErrRes.outcome).toBe('offline');
    expect((await listSyncQueue()).length).toBe(1);

    // Back online & healthy -> flushes queue cleanly.
    syncProvider.failNetwork = false;
    clock = 12_500;
    const okRes = await engine.syncNow();
    expect(okRes.outcome).toBe('synced');
    expect(okRes.syncedBooks).toBe(1);
    expect(okRes.lastSyncAt).toBe(12_500);
    expect((await listSyncQueue()).length).toBe(0);

    // Verify gzipped progress-index.json.gz roundtrip (with inline anchor & bookmarks, no separate state files)
    const rawIdx = syncProvider.files.get(PROGRESS_INDEX_PATH)!;
    const decodedIdx = JSON.parse(
      new TextDecoder().decode(await nodeCompute.gzipDecompress(rawIdx))
    ) as ProgressIndexEntry[];
    expect(decodedIdx).toHaveLength(1);
    expect(decodedIdx[0]!.sourceUri).toBe('alex@dropbox:/BOOKS/Dune.epub');
    expect(decodedIdx[0]!.providerHashes).toEqual({ dropbox: 'dbx-provider-hash-1' });
    expect(decodedIdx[0]!.p).toBe(42.5);
    expect(decodedIdx[0]!.anchor?.chapterId).toBe('ch2');
    expect(decodedIdx[0]!.bookmarks).toHaveLength(1);
    expect(syncProvider.files.has('recent.json')).toBe(false);
    expect(Array.from(syncProvider.files.keys()).sort()).toEqual([
      PROGRESS_INDEX_PATH,
      SYNC_SETTINGS_PATH,
    ]);
  });

  it('preserves >1,000 entries in progress-index.json.gz without truncation ordered newest first', async () => {
    const syncProvider = createMemorySyncProvider(true);
    const totalCount = 1050;
    const existingEntries: ProgressIndexEntry[] = Array.from({ length: totalCount }, (_, i) => ({
      bookId: `bk_${i}`,
      contentHash: `hash_${i}`,
      pathSuffix: `books/book_${i}.epub`,
      fileName: `book_${i}.epub`,
      sourceUri: `alex@dropbox:/books/book_${i}.epub`,
      title: `Book ${i}`,
      p: i % 100,
      t: 100 + i,
    }));
    await syncProvider.writeSyncFile(
      PROGRESS_INDEX_PATH,
      await nodeCompute.gzipCompress(new TextEncoder().encode(JSON.stringify(existingEntries)))
    );

    const engine = new CloudSyncEngine({
      getSyncProvider: () => syncProvider,
      fileStore: createMemoryFileStore(),
      compute: nodeCompute,
      now: () => 9999,
    });

    const readBack = await engine.readRemoteProgressIndex(syncProvider);
    await engine.writeRemoteProgressIndex(syncProvider, readBack);
    const saved = await engine.readRemoteProgressIndex(syncProvider);
    expect(saved).toHaveLength(totalCount);
    expect(saved[0]!.bookId).toBe(`bk_${totalCount - 1}`);
    expect(saved[totalCount - 1]!.bookId).toBe('bk_0');
  });

  it('keeps a synced rewind over retained state and a later reopen over deletion', async () => {
    const provider = createMemorySyncProvider();
    const book = makeBook({
      syncBookId: 'book',
      contentHash: 'edition',
      lastOpenedAt: 600,
      addedAt: 1,
    });
    await putBookMetadata(book);
    await putBookState({ pathHash: book.pathHash, updatedAt: 100, percent: 90 });
    const index = {
      bookId: 'book',
      contentHash: 'edition',
      fileName: 'dune.epub',
      pathSuffix: 'books/dune.epub',
      p: 40,
      t: 200,
    };
    await putPersistedProgressIndex([index]);
    provider.files.set(
      PROGRESS_INDEX_PATH,
      gzipSync(JSON.stringify({ entries: [], tombstones: { book: 500 } }))
    );
    const engine = new CloudSyncEngine({ getSyncProvider: () => provider, compute: nodeCompute });
    expect((await engine.syncNow({ forcePull: true })).outcome).toBe('synced');
    expect(await engine.readRemoteProgressIndexBundle(provider)).toMatchObject({
      entries: [{ p: 40, t: 600, stateUpdatedAt: 200, lastOpenedAt: 600 }],
      tombstones: {},
    });
    expect(await getBookState(book.pathHash)).toMatchObject({ percent: 40 });
  });

  it('does not interpret missing baseline as two advances from epoch zero', async () => {
    const provider = createMemorySyncProvider();
    const local = { bookId: 'a', contentHash: 'a', fileName: 'a', pathSuffix: 'a', t: 10, p: 80 };
    await putPersistedProgressIndex([local]);
    provider.files.set(PROGRESS_INDEX_PATH, gzipSync(JSON.stringify([{ ...local, t: 20, p: 30 }])));
    const engine = new CloudSyncEngine({ getSyncProvider: () => provider, compute: nodeCompute });
    expect((await engine.syncNow({ forcePull: true })).outcome).toBe('synced');
    expect(await getPersistedProgressIndex()).toMatchObject([{ p: 30, lastOpenedAt: 20 }]);
  });

  it('syncs an explicit TXT encoding independently of the winning reading position', async () => {
    const provider = createMemorySyncProvider();
    const book = makeBook({
      fileName: 'novel.txt',
      format: 'txt',
      syncBookId: 'book',
      contentHash: 'same-bytes',
      textEncoding: 'windows-1251',
      textEncodingUpdatedAt: 300,
      lastOpenedAt: 100,
      addedAt: 100,
    });
    await putBookMetadata(book);
    const local = await upsertLocalProgressIndexForBook(book);
    expect(local?.textEncoding).toBe('windows-1251');
    provider.files.set(
      PROGRESS_INDEX_PATH,
      gzipSync(
        JSON.stringify([
          {
            ...local,
            textEncoding: 'utf-8',
            textEncodingUpdatedAt: 200,
            p: 60,
            t: 400,
            stateUpdatedAt: 400,
          },
        ])
      )
    );
    const engine = new CloudSyncEngine({ getSyncProvider: () => provider, compute: nodeCompute });
    await engine.markProgressIndexDirty();

    expect((await engine.flushIfDirty()).outcome).toBe('synced');
    const entries = await engine.readRemoteProgressIndex(provider);
    expect(entries).toMatchObject([{ p: 60, stateUpdatedAt: 400, lastOpenedAt: 100 }]);
    expect(findProgressTextEncoding(entries, book.contentHash)).toEqual({
      textEncoding: 'windows-1251',
      textEncodingUpdatedAt: 300,
    });
    expect(await getPersistedProgressIndex()).toMatchObject([{ textEncoding: 'windows-1251' }]);
  });

  it('postpones the periodic background sync after a forced sync', async () => {
    const provider = createMemorySyncProvider();
    const interval = 61_234;
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
    const clearTimeoutSpy = vi.spyOn(globalThis, 'clearTimeout');
    const engine = new CloudSyncEngine({
      getSyncProvider: () => provider,
      compute: nodeCompute,
      syncIntervalMs: interval,
    });
    const stop = engine.startLifecycleListeners();
    try {
      const scheduled = () => setTimeoutSpy.mock.calls.filter((c) => c[1] === interval).length;
      expect(scheduled()).toBe(1);
      expect((await engine.syncNow({ forcePull: true })).outcome).toBe('synced');
      // Completing the forced cycle cleared and re-scheduled the periodic
      // timer a full interval out instead of leaving the fixed schedule.
      expect(scheduled()).toBeGreaterThanOrEqual(2);
      expect(clearTimeoutSpy.mock.calls.length).toBeGreaterThanOrEqual(1);
    } finally {
      stop();
      setTimeoutSpy.mockRestore();
      clearTimeoutSpy.mockRestore();
    }
  });

  it('throttles chapter-triggered flushes via flushIfDirtyThrottled', async () => {
    const provider = createMemorySyncProvider();
    const book = makeBook();
    await putBookMetadata(book);
    await putBookState({ pathHash: book.pathHash, updatedAt: 100, percent: 50 });
    let clock = 100_000;
    const engine = new CloudSyncEngine({
      getSyncProvider: () => provider,
      compute: nodeCompute,
      now: () => clock,
    });

    await engine.markBookStateDirty(book.pathHash);
    expect((await engine.flushIfDirtyThrottled(30_000)).outcome).toBe('synced');
    expect((await listSyncQueue()).length).toBe(0);

    // Immediately re-dirtied: inside the throttle window the flush is
    // skipped and the item stays queued for the periodic tick.
    await engine.markBookStateDirty(book.pathHash);
    expect((await engine.flushIfDirtyThrottled(30_000)).outcome).toBe('noop-clean');
    expect((await listSyncQueue()).length).toBe(1);

    clock += 30_001;
    expect((await engine.flushIfDirtyThrottled(30_000)).outcome).toBe('synced');
    expect((await listSyncQueue()).length).toBe(0);
  });

  it('rejects upload-local if another device initialized the probed backend', async () => {
    const provider = withCreateOnlyHistory();
    const engine = new CloudSyncEngine({ getSyncProvider: () => provider, compute: nodeCompute });
    const probe = await engine.probeSyncBackend(provider);
    const bytes = gzipSync(JSON.stringify([{ bookId: 'theirs', p: 90, t: 20 }]));
    provider.files.set(PROGRESS_INDEX_PATH, bytes);
    expect(
      (await engine.switchSyncBackend(provider, 'upload-local', { preloadedProbe: probe }))
        .errorCode
    ).toBe('CONFLICT');
    expect(provider.files.get(PROGRESS_INDEX_PATH)).toEqual(bytes);
    expect(provider.files.has(SYNC_SETTINGS_PATH)).toBe(false);
  });

  it('uploads local history with create-only support and refuses to replace even an empty existing file', async () => {
    const provider = createMemorySyncProvider();
    const engine = new CloudSyncEngine({ getSyncProvider: () => provider, compute: nodeCompute });
    const local = {
      bookId: 'ours',
      contentHash: 'ours',
      fileName: 'ours.fb2',
      pathSuffix: 'ours.fb2',
      t: 10,
      p: 80,
    };
    await putPersistedProgressIndex([local]);
    provider.createSyncFile = vi.fn(async (path, data) => {
      if (provider.files.has(path))
        throw new CloudStorageError({ code: 'CONFLICT', providerType: provider.providerType });
      provider.files.set(path, data);
    });
    const write = vi.spyOn(provider, 'writeSyncFile');
    const empty = await engine.probeSyncBackend(provider);
    expect(empty.hasRemoteData).toBe(false);
    expect(
      (await engine.switchSyncBackend(provider, 'upload-local', { preloadedProbe: empty })).outcome
    ).toBe('synced');
    expect(await engine.readRemoteProgressIndex(provider)).toEqual([local]);
    expect(provider.createSyncFile).toHaveBeenCalledWith(
      PROGRESS_INDEX_PATH,
      expect.any(Uint8Array),
      'application/gzip'
    );
    expect(write).not.toHaveBeenCalledWith(
      PROGRESS_INDEX_PATH,
      expect.anything(),
      expect.anything()
    );

    provider.files.delete(SYNC_SETTINGS_PATH);
    const existing = gzipSync('[]');
    provider.files.set(PROGRESS_INDEX_PATH, existing);
    expect(await engine.probeSyncBackend(provider)).toMatchObject({
      hasRemoteData: true,
      remoteEntryCount: 0,
    });
    write.mockClear();
    expect(
      (await engine.switchSyncBackend(provider, 'upload-local', { preloadedProbe: empty }))
        .errorCode
    ).toBe('CONFLICT');
    expect(provider.files.get(PROGRESS_INDEX_PATH)).toBe(existing);
    expect(write).not.toHaveBeenCalled();
  });

  it('uses the observed revision for an empty file and does not retry a raced initialization as overwrite', async () => {
    const provider = createMemorySyncProvider();
    const engine = new CloudSyncEngine({ getSyncProvider: () => provider, compute: nodeCompute });
    provider.files.set(PROGRESS_INDEX_PATH, gzipSync('[]'));
    provider.readVersionedSyncFile = async (path) => ({
      data: await provider.readSyncFile(path),
      version: 'empty-revision',
    });
    const other = gzipSync(JSON.stringify({ entries: [], tombstones: { removed: 99 } }));
    provider.writeVersionedSyncFile = vi.fn(async (path, _bytes, expected) => {
      expect(expected).toBe('empty-revision');
      provider.files.set(path, other);
      throw new CloudStorageError({ code: 'CONFLICT', providerType: provider.providerType });
    });
    expect((await engine.switchSyncBackend(provider, 'upload-local')).errorCode).toBe('CONFLICT');
    expect(provider.writeVersionedSyncFile).toHaveBeenCalledTimes(1);
    expect(provider.files.get(PROGRESS_INDEX_PATH)).toEqual(other);
  });

  it('retries a failed first-open upload without another user edit', async () => {
    const provider = createMemorySyncProvider();
    const book = makeBook({ syncBookId: 'book', contentHash: 'edition' });
    await putBookMetadata(book);
    const engine = new CloudSyncEngine({ getSyncProvider: () => provider, compute: nodeCompute });
    vi.spyOn(provider, 'writeSyncFile').mockRejectedValueOnce(new TypeError('Failed to fetch'));
    expect(await engine.pullOpenedBookState(book, 0)).toEqual({ outcome: 'skipped' });
    expect(await listSyncQueue()).toMatchObject([{ pathHash: book.pathHash }]);
    expect((await engine.flushIfDirty()).outcome).toBe('synced');
    expect(await listSyncQueue()).toEqual([]);
    expect(await engine.readRemoteProgressIndex(provider)).toMatchObject([{ bookId: 'book' }]);
  });

  it.each(['readVersionedSyncFile', 'writeVersionedSyncFile'] as const)(
    'fails closed without %s, leaving the first open queued',
    async (missing) => {
      const provider = withCreateOnlyHistory();
      delete provider[missing];
      const book = makeBook({ syncBookId: 'book', contentHash: 'edition' });
      await putBookMetadata(book);
      const engine = new CloudSyncEngine({ getSyncProvider: () => provider, compute: nodeCompute });
      expect(await engine.pullOpenedBookState(book, 0)).toEqual({ outcome: 'skipped' });
      expect(provider.files.size).toBe(0);
      expect(await listSyncQueue()).toMatchObject([{ pathHash: book.pathHash }]);
    }
  );

  it('uses the latest duplicate state during explicit local overwrite', async () => {
    const provider = createMemorySyncProvider();
    for (const [pathHash, updatedAt, percent] of [
      ['a', 200, 30],
      ['z', 100, 90],
    ] as const) {
      await putBookMetadata(makeBook({ pathHash, syncBookId: 'book', contentHash: 'edition' }));
      await putBookState({ pathHash, percent, updatedAt });
    }
    const engine = new CloudSyncEngine({ getSyncProvider: () => provider, compute: nodeCompute });
    expect((await engine.switchSyncBackend(provider, 'use-local')).outcome).toBe('synced');
    expect(await engine.readRemoteProgressIndex(provider)).toMatchObject([
      { p: 30, stateUpdatedAt: 200 },
    ]);
  });

  it('runs a full stale pull behind opened-book reconciliation', async () => {
    const provider = createMemorySyncProvider();
    const book = makeBook({ syncBookId: 'book', contentHash: 'edition' });
    await putBookMetadata(book);
    const engine = new CloudSyncEngine({ getSyncProvider: () => provider, compute: nodeCompute });
    let full: ReturnType<typeof engine.syncIfStale> | undefined;
    const read = provider.readSyncFile.bind(provider);
    const spy = vi.spyOn(provider, 'readSyncFile').mockImplementation(async (path) => {
      if (!full && path === PROGRESS_INDEX_PATH) full = engine.syncIfStale();
      return read(path);
    });
    await engine.pullOpenedBookState(book, 0);
    expect((await full)?.outcome).toBe('synced');
    expect(spy).toHaveBeenCalledWith(SYNC_SETTINGS_PATH);
    expect(spy).toHaveBeenCalledWith(ASSETS_MANIFEST_PATH);
  });

  it('adopts the further concurrent position and acknowledges dirty work', async () => {
    const syncProvider = createMemorySyncProvider(true);
    const fileStore = createMemoryFileStore();
    await fileStore.writeBytes('raw_book_1', new Uint8Array([1, 2, 3]));
    const book = makeBook({ syncBookId: 'bk_conflict_1', contentHash: 'edition' });
    await putBookMetadata(book);

    const remoteEntry: ProgressIndexEntry = {
      bookId: 'bk_conflict_1',
      contentHash: book.contentHash!,
      pathSuffix: 'books/dune.epub',
      fileName: 'dune.epub',
      t: 5000,
      p: 78,
      anchor: {
        chapterId: 'ch4',
        chapterIndex: 3,
        blockIndex: 1,
        charOffset: 0,
        contextBefore: '',
        contextAfter: 'remote',
        globalPercent: 78,
        updatedAt: 5000,
      },
    };
    await syncProvider.writeSyncFile(
      PROGRESS_INDEX_PATH,
      await nodeCompute.gzipCompress(new TextEncoder().encode(JSON.stringify([remoteEntry])))
    );

    await putBookState({
      pathHash: book.pathHash,
      updatedAt: 4500,
      percent: 62,
      syncBookId: 'bk_conflict_1',
    });

    const conflicts: Array<{ bookId: string; localPct: number; remotePct: number }> = [];
    const engine = new CloudSyncEngine({
      getSyncProvider: () => syncProvider,
      fileStore,
      compute: nodeCompute,
      onBookConflict: (c) => {
        conflicts.push({
          bookId: c.bookId,
          localPct: c.local.percent,
          remotePct: c.remote.percent,
        });
      },
    });
    // Both local (4500) and remote (5000) moved since sessionBase (3000) -> true conflict.
    engine.recordSessionBaseUpdatedAt(book.pathHash, 3000);
    await engine.markBookStateDirty(book.pathHash);

    const res = await engine.syncNow();
    expect(res.outcome).toBe('synced');
    expect(res.conflicts).toBe(0);
    expect(conflicts).toEqual([]);
    expect((await getBookState(book.pathHash))?.percent).toBe(78);
    const stillRemote = (await engine.readRemoteProgressIndex(syncProvider)).find(
      (e) => e.bookId === 'bk_conflict_1'
    );
    expect(stillRemote?.p).toBe(78);
    expect(stillRemote?.anchor?.chapterId).toBe('ch4');
    expect(await listSyncQueue()).toHaveLength(0);
  });

  it('retains the common ancestor after a failed upload; merges progress, additions and explicit removals on retry', async () => {
    const provider = createMemorySyncProvider();
    const book = makeBook({ syncBookId: 'book', contentHash: 'edition' });
    const pathHash = book.pathHash;
    await putBookMetadata(book);
    const anchor = {
      chapterId: 'c',
      chapterIndex: 0,
      blockIndex: 0,
      charOffset: 3,
      contextBefore: '',
      contextAfter: '',
      globalPercent: 10,
      updatedAt: 100,
    };
    const mark = (id: string) => ({ id, anchor, label: id, createdAt: 100 });
    await putBookState({ pathHash, updatedAt: 100, percent: 10, bookmarks: [mark('removed')] });
    const engine = new CloudSyncEngine({
      getSyncProvider: () => provider,
      compute: nodeCompute,
      fileStore: createMemoryFileStore(),
    });
    await engine.syncNow({ forcePull: true });
    const [initial] = await engine.readRemoteProgressIndex(provider);
    await putBookState({
      pathHash,
      updatedAt: 200,
      percent: 70,
      bookmarks: [mark('local')],
      bookmarkTombstones: { removed: 200 },
    });
    await engine.markBookStateDirty(pathHash);
    vi.spyOn(provider, 'writeSyncFile').mockRejectedValueOnce(new TypeError('offline'));
    expect((await engine.syncNow()).outcome).toBe('offline');
    expect(engine.getSessionBaseUpdatedAt(pathHash)).toBe(100);
    expect(await listSyncQueue()).toHaveLength(1);
    provider.files.set(
      PROGRESS_INDEX_PATH,
      gzipSync(
        JSON.stringify([
          { ...initial, p: 50, stateUpdatedAt: 300, bookmarks: [mark('removed'), mark('remote')] },
        ])
      )
    );
    expect((await engine.syncNow()).outcome).toBe('synced');
    const [merged] = await engine.readRemoteProgressIndex(provider);
    expect(merged?.p).toBe(70);
    expect(merged?.bookmarks?.map((m) => m.id)).toEqual(['local', 'remote']);
    expect(merged?.bookmarkTombstones).toEqual({ removed: 200 });
    expect((await getBookState(pathHash))?.bookmarks).toEqual(merged?.bookmarks);
    // Cloud only changes bookmarks, while the reader intentionally backs up.
    await putBookState({ ...(await getBookState(pathHash))!, updatedAt: 400, percent: 20 });
    await engine.markBookStateDirty(pathHash);
    provider.files.set(
      PROGRESS_INDEX_PATH,
      gzipSync(
        JSON.stringify([
          { ...merged, stateUpdatedAt: 500, bookmarks: [mark('third'), mark('removed')] },
        ])
      )
    );
    expect((await engine.syncNow()).outcome).toBe('synced');
    const [rewound] = await engine.readRemoteProgressIndex(provider);
    expect(rewound?.p).toBe(20);
    expect(rewound?.bookmarks?.map((m) => m.id)).toEqual(['local', 'remote', 'third']);
  });

  it('does not turn a bookmark-only edit during upload into a rewind', async () => {
    const provider = createMemorySyncProvider();
    const book = makeBook({ syncBookId: 'book', contentHash: 'edition' });
    const state = { pathHash: book.pathHash, percent: 10, updatedAt: 10 };
    await putBookMetadata(book);
    await putBookState(state);
    const engine = new CloudSyncEngine({
      getSyncProvider: () => provider,
      compute: nodeCompute,
      fileStore: createMemoryFileStore(),
    });
    await engine.syncNow({ forcePull: true });
    const [base] = await engine.readRemoteProgressIndex(provider);
    // A second local book requires an upload while cloud progress for the first book is pulled.
    await putPersistedProgressIndex([base!, { ...base!, bookId: 'other' }]);
    provider.files.set(
      PROGRESS_INDEX_PATH,
      gzipSync(JSON.stringify([{ ...base, p: 80, stateUpdatedAt: 20 }]))
    );
    const mark = {
      id: 'late',
      label: 'late',
      createdAt: 30,
      anchor: {
        chapterId: 'c',
        chapterIndex: 0,
        blockIndex: 0,
        charOffset: 0,
        contextBefore: '',
        contextAfter: '',
        globalPercent: 10,
        updatedAt: 10,
      },
    };
    const write = provider.writeSyncFile.bind(provider);
    vi.spyOn(provider, 'writeSyncFile').mockImplementationOnce(async (path, data) => {
      await putBookState({ ...state, updatedAt: 30, bookmarks: [mark] });
      await putPersistedProgressIndex(
        (await getPersistedProgressIndex()).map((e) =>
          e.bookId === 'book' ? { ...e, stateUpdatedAt: 30, bookmarks: [mark] } : e
        )
      );
      await engine.markBookStateDirty(book.pathHash);
      await write(path, data);
    });
    expect((await engine.syncNow({ forcePull: true })).outcome).toBe('synced');
    expect(await getBookState(book.pathHash)).toMatchObject({ percent: 80, bookmarks: [mark] });
    expect((await getPersistedProgressIndex()).find((e) => e.bookId === 'book')).toMatchObject({
      p: 80,
      bookmarks: [mark],
    });
    expect((await engine.syncNow()).outcome).toBe('synced');
    expect(
      (await engine.readRemoteProgressIndex(provider)).find((e) => e.bookId === 'book')
    ).toMatchObject({ p: 80, bookmarks: [mark] });
  });

  it('rebases a rejected write on a concurrent different-book update; never falls back to overwrite', async () => {
    const provider = createMemorySyncProvider();
    const local = { bookId: 'a', contentHash: 'a', fileName: 'a', pathSuffix: 'a', t: 10, p: 25 };
    const other = { ...local, bookId: 'b', t: 20 };
    await putPersistedProgressIndex([local]);
    const engine = new CloudSyncEngine({
      getSyncProvider: () => provider,
      compute: nodeCompute,
      fileStore: createMemoryFileStore(),
    });
    let rev: string | null = null;
    const versions: (string | null)[] = [];
    provider.readVersionedSyncFile = async (path) => ({
      data: await provider.readSyncFile(path),
      version: rev,
    });
    const conflict = () => new CloudStorageError({ code: 'CONFLICT', providerType: 'mock' });
    provider.writeVersionedSyncFile = async (path, data, expected) => {
      versions.push(expected);
      if (rev === null) {
        rev = 'b1';
        provider.files.set(
          path,
          gzipSync(JSON.stringify({ entries: [other], tombstones: { gone: 1 } }))
        );
        throw conflict();
      }
      expect(expected).toBe(rev);
      provider.files.set(path, data);
      rev = 'merged';
    };
    const legacy = vi.spyOn(provider, 'writeSyncFile');
    await engine.markProgressIndexDirty();
    expect((await engine.syncNow()).outcome).toBe('synced');
    expect(versions).toEqual([null, 'b1']);
    expect(await engine.readRemoteProgressIndexBundle(provider)).toMatchObject({
      entries: [other, local],
      tombstones: { gone: 1 },
    });
    const failed = vi.fn(async () => {
      throw conflict();
    });
    provider.writeVersionedSyncFile = failed;
    await putPersistedProgressIndex([{ ...local, p: 50 }, other]);
    await engine.markProgressIndexDirty();
    expect((await engine.syncNow()).errorCode).toBe('CONFLICT');
    expect(failed).toHaveBeenCalledTimes(3);
    expect(legacy.mock.calls.some(([path]) => path === PROGRESS_INDEX_PATH)).toBe(false);
    expect(await listSyncQueue()).toHaveLength(1);
  });

  it('preserves local edits and replacement queue IDs created while an upload is in flight', async () => {
    const provider = createMemorySyncProvider();
    const book = makeBook({ syncBookId: 'a', contentHash: 'edition' });
    const state = { pathHash: book.pathHash, updatedAt: 10, percent: 60 };
    await putBookMetadata(book);
    await putBookState(state);
    const engine = new CloudSyncEngine({
      getSyncProvider: () => provider,
      compute: nodeCompute,
      fileStore: createMemoryFileStore(),
    });
    await engine.markBookStateDirty(book.pathHash);
    const write = provider.writeSyncFile.bind(provider);
    vi.spyOn(provider, 'writeSyncFile').mockImplementationOnce(async (path, data) => {
      await putBookState({ ...state, updatedAt: 11, percent: 30 });
      await putPersistedProgressIndex([
        { bookId: 'b', contentHash: 'b', fileName: 'b', pathSuffix: 'b', p: 20, t: 20 },
      ]);
      await engine.markBookStateDirty(book.pathHash);
      await write(path, data);
    });
    expect((await engine.syncNow()).outcome).toBe('synced');
    expect((await getBookState(book.pathHash))?.percent).toBe(30);
    expect(await listSyncQueue()).toHaveLength(1);
    expect((await getPersistedProgressIndex()).map((e) => e.bookId)).toContain('b');
    expect((await engine.syncNow()).outcome).toBe('synced');
    expect((await engine.readRemoteProgressIndex(provider)).find((e) => e.bookId === 'a')?.p).toBe(
      30
    );
  });

  it('syncs SyncedReaderSettings in settings.json while NEVER leaking or overwriting DeviceLocalSettings', async () => {
    const syncProvider = createMemorySyncProvider(true);
    saveDeviceSettings({
      ...loadDeviceSettings(),
      desktopMaxWidthMode: 'custom',
      desktopMaxWidthPx: 940,
      mobileBodySizePx: 21,
      desktopBodySizePx: 40,
      mobileHeadingSizePx: 22,
      desktopHeadingSizePx: 47,
      mobileStatusSizePx: 16,
      desktopStatusSizePx: 27,
      cacheLimitPreset: '2gb',
      extendedReadingArea: true,
    });
    const deviceBeforeSync = loadDeviceSettings();
    const baseSynced = loadSyncedSettings();
    saveSyncedSettings({
      ...baseSynced,
      themeMode: 'dark',
      typography: {
        ...baseSynced.typography,
        body: { ...baseSynced.typography.body, lineHeight: 1.6 },
        heading: { ...baseSynced.typography.heading, italic: true },
        statusAndNotes: { ...baseSynced.typography.statusAndNotes, lineHeight: 1.5 },
      },
    });

    const engine = new CloudSyncEngine({
      getSyncProvider: () => syncProvider,
      fileStore: createMemoryFileStore(),
      compute: nodeCompute,
      now: () => 50_000,
    });
    await engine.markSettingsDirty();
    await engine.syncNow();

    const uploaded = JSON.parse(
      new TextDecoder().decode(syncProvider.files.get(SYNC_SETTINGS_PATH)!)
    ) as RemoteSettingsFile;
    expect(uploaded.settings.typography).toMatchObject({
      body: { lineHeight: 1.6 },
      heading: { italic: true },
      statusAndNotes: { lineHeight: 1.5 },
    });
    const expectNoDeviceSettings = (settings: RemoteSettingsFile['settings']) => {
      expect(settings).not.toHaveProperty('fontSize');
      for (const key of Object.keys(deviceBeforeSync)) {
        expect(settings).not.toHaveProperty(key);
      }
      for (const group of ['body', 'heading', 'statusAndNotes'] as const) {
        expect(settings.typography[group]).not.toHaveProperty('sizePx');
      }
    };
    expectNoDeviceSettings(uploaded.settings);

    // A newer cloud payload can still contain legacy sizes and stray device-local fields.
    const rogueRemote = {
      updatedAt: uploaded.updatedAt + 10_000,
      settings: {
        ...uploaded.settings,
        fontSize: 26,
        typography: {
          ...uploaded.settings.typography,
          body: { ...uploaded.settings.typography.body, sizePx: 26, lineHeight: 1.8 },
          heading: { ...uploaded.settings.typography.heading, sizePx: 30, italic: false },
          statusAndNotes: {
            ...uploaded.settings.typography.statusAndNotes,
            sizePx: 19,
            lineHeight: 1.7,
          },
        },
        mobileBodySizePx: 27,
        desktopBodySizePx: 28,
        mobileHeadingSizePx: 28,
        desktopHeadingSizePx: 30,
        mobileStatusSizePx: 18,
        desktopStatusSizePx: 20,
        desktopMaxWidthPx: 600,
        extendedReadingArea: false,
      },
    };
    await syncProvider.writeSyncFile(
      SYNC_SETTINGS_PATH,
      new TextEncoder().encode(JSON.stringify(rogueRemote))
    );

    expect((await engine.syncNow({ forcePull: true })).outcome).toBe('synced');
    const pulled = loadSyncedSettings();
    expect(pulled.typography).toMatchObject({
      body: { lineHeight: 1.8 },
      heading: { italic: false },
      statusAndNotes: { lineHeight: 1.7 },
    });
    expectNoDeviceSettings(pulled);
    expect(loadDeviceSettings()).toEqual(deviceBeforeSync);
  });

  it.each([
    { localTs: 20_000, remoteTs: 10_000, winner: 'dark' },
    { localTs: 10_000, remoteTs: 20_000, winner: 'light' },
    { localTs: 10_000, remoteTs: 10_000, winner: 'dark' },
  ] as const)(
    'publishes the union of catalog flags with local settings at $localTs and remote at $remoteTs',
    async ({ localTs, remoteTs, winner }) => {
      const provider = createMemorySyncProvider();
      const onSyncedSettingsApplied = vi.fn();
      const engine = new CloudSyncEngine({
        getSyncProvider: () => provider,
        compute: nodeCompute,
        isOnline: () => true,
        onSyncedSettingsApplied,
      });
      const base = loadSyncedSettings();
      const flag = (enabled: boolean, updatedAt: number) => ({ enabled, updatedAt });
      saveSyncedSettings({
        ...base,
        themeMode: 'dark',
        metadataCatalogSources: {
          local: flag(true, 4_000),
          localNewer: flag(true, 7_000),
          tie: flag(true, 6_000),
        },
      });
      setSyncedSettingsUpdatedAt(localTs);
      const remote: RemoteSettingsFile = {
        updatedAt: remoteTs,
        settings: {
          ...base,
          themeMode: 'light',
          metadataCatalogSources: {
            remote: flag(true, 5_000),
            localNewer: flag(false, 6_000),
            tie: flag(false, 6_000),
          },
        },
      };
      await provider.writeSyncFile(
        SYNC_SETTINGS_PATH,
        new TextEncoder().encode(JSON.stringify(remote))
      );
      const write = vi.spyOn(provider, 'writeSyncFile');
      const expectedFlags = {
        local: flag(true, 4_000),
        localNewer: flag(true, 7_000),
        remote: flag(true, 5_000),
        tie: flag(false, 6_000),
      };
      expect((await engine.syncNow({ forcePull: true })).outcome).toBe('synced');
      expect(loadSyncedSettings()).toMatchObject({
        themeMode: winner,
        metadataCatalogSources: expectedFlags,
      });
      expect(onSyncedSettingsApplied).toHaveBeenCalledWith(
        expect.objectContaining({ metadataCatalogSources: expectedFlags })
      );
      const payload = JSON.parse(
        new TextDecoder().decode(provider.files.get(SYNC_SETTINGS_PATH)!)
      ) as RemoteSettingsFile;
      expect(payload.updatedAt).toBe(Math.max(localTs, remoteTs));
      expect(payload.settings).toMatchObject({
        themeMode: winner,
        metadataCatalogSources: expectedFlags,
      });

      write.mockClear();
      await engine.syncNow({ forcePull: true });
      expect(write.mock.calls.some(([path]) => path === SYNC_SETTINGS_PATH)).toBe(false);
    }
  );

  it('detects remote book updates via getFileMeta, streams new file, re-parses, and re-resolves ReadingAnchor', async () => {
    const syncProvider = createMemorySyncProvider(true);
    const fileStore = createMemoryFileStore();
    await fileStore.writeBytes('raw_book_1', new Uint8Array([1, 1, 1]));

    const book = makeBook({
      chapterCount: 4,
      remoteEtag: 'rev-1',
      remoteSize: 1000,
      remoteMtime: 5000,
    });
    await putBookMetadata(book);
    await putBookState({
      pathHash: book.pathHash,
      updatedAt: 5000,
      percent: 50,
      anchor: {
        chapterId: 'ch-epilogue',
        chapterIndex: 3,
        blockIndex: 2,
        charOffset: 5,
        contextBefore: 'before',
        contextAfter: 'after',
        globalPercent: 50,
        updatedAt: 5000,
      },
    });

    const newBytes = new TextEncoder().encode('Updated FB2/EPUB edition with extra chapters');
    const sourceProvider: BookSourceProvider = {
      sourceId: 'dropbox:default',
      providerType: 'dropbox',
      displayName: 'Dropbox',
      getAccountLabel: () => 'alex',
      async isAuthenticated() {
        return true;
      },
      async authenticate() {},
      async logout() {},
      async listDirectory() {
        return [];
      },
      async getFileMeta(): Promise<CloudFileEntry> {
        return {
          id: 'id:1',
          name: 'Dune.epub',
          relativePath: 'BOOKS/Dune.epub',
          isFolder: false,
          size: newBytes.byteLength,
          mtime: 9999,
          eTag: 'rev-2-updated',
          providerHash: 'dbx-new-hash-2',
        };
      },
      async downloadFileStream() {
        return new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(newBytes);
            controller.close();
          },
        });
      },
    };

    const reparseMock = vi.fn(async (target: BookMetadata): Promise<BookMetadata> => ({
      ...target,
      chapterCount: 6,
      // Simulate chapter shifted from index 3 -> index 4 when prologue/extra chapter was inserted!
      chapterIds: ['front', 'ch1', 'ch2', 'ch3', 'ch-epilogue', 'extra'],
      spineHrefs: ['front', 'ch1', 'ch2', 'ch3', 'ch-epilogue', 'extra'],
    }));

    const engine = new CloudSyncEngine({
      getSyncProvider: () => syncProvider,
      getBookSourceProviders: () => [sourceProvider],
      fileStore,
      compute: nodeCompute,
      reparseBook: reparseMock,
    });

    const result = await engine.checkRemoteBookUpdate(book);
    expect(result.status).toBe('updated');
    if (result.status === 'updated') {
      expect(result.metadata.remoteEtag).toBe('rev-2-updated');
      expect(result.metadata.providerHash).toBe('dbx-new-hash-2');
      expect(result.metadata.contentHash).toMatch(/^[a-f0-9]{64}$/);
      expect(result.state?.anchor?.chapterIndex).toBe(4);
    }
    const persisted = await getBookMetadata(book.pathHash);
    expect(persisted?.remoteEtag).toBe('rev-2-updated');
    const savedState = await getBookState(book.pathHash);
    expect(savedState?.anchor?.chapterIndex).toBe(4);
  });

  it.each(['remote', 'local-retry', 'missing-hash'])(
    'pulls changed books with %s progress',
    async (mode) => {
      const syncProvider = createMemorySyncProvider(true);
      const fileStore = createMemoryFileStore();
      const unchangedBytes = new Uint8Array([2, 2, 2]);
      await fileStore.writeBytes('raw_book_1', new Uint8Array([1, 1, 1]));
      await fileStore.writeBytes('raw_book_2', unchangedBytes);
      // raw_book_3 intentionally absent: history-only book without a local payload.

      const changedBook = makeBook({
        pathHash: 'hash-book-1',
        opfsKey: 'raw_book_1',
        relativePath: 'BOOKS/Dune.epub',
        syncBookId: 'bk-book-1',
        contentHash: 'd'.repeat(64),
        fileSize: 3,
        remoteEtag: 'rev-1',
        remoteSize: 4096,
        remoteMtime: 5000,
        isPinned: false,
      });
      const unchangedBook = makeBook({
        pathHash: 'hash-book-2',
        opfsKey: 'raw_book_2',
        relativePath: 'BOOKS/Other.epub',
        fileName: 'Other.epub',
        sourceUri: 'alex@dropbox:/BOOKS/Other.epub',
        syncBookId: 'bk-book-2',
        fileSize: unchangedBytes.byteLength,
        remoteEtag: 'rev-1',
        remoteSize: unchangedBytes.byteLength,
        remoteMtime: 5000,
        isPinned: false,
      });
      const historyOnlyBook = makeBook({
        pathHash: 'hash-book-3',
        opfsKey: 'raw_book_3',
        relativePath: 'BOOKS/Gone.epub',
        fileName: 'Gone.epub',
        sourceUri: 'alex@dropbox:/BOOKS/Gone.epub',
        syncBookId: 'bk-book-3',
        remoteEtag: 'rev-1',
        remoteSize: 4096,
        remoteMtime: 5000,
        isPinned: true,
      });
      await putBookMetadata(changedBook);
      await putBookMetadata(unchangedBook);
      await putBookMetadata(historyOnlyBook);
      if (mode === 'local-retry') {
        await putBookState({ pathHash: changedBook.pathHash, percent: 42, updatedAt: 12000 });
      }

      const newBytes = new TextEncoder().encode('New edition bytes');
      // The received index: Dune changed on the other device (new hash),
      // Other is still the cached edition, Gone differs but has no payload.
      const remoteEntries: ProgressIndexEntry[] = [
        {
          bookId: 'bk-book-1',
          contentHash: mode === 'missing-hash' ? '' : await computeSampledContentHash(newBytes),
          pathSuffix: 'BOOKS/Dune.epub',
          fileName: 'Dune.epub',
          sourceUri: changedBook.sourceUri,
          fileSize: newBytes.byteLength,
          p: 42,
          t: 9000,
        },
        {
          bookId: 'bk-book-2',
          contentHash: await computeSampledContentHash(unchangedBytes),
          pathSuffix: 'BOOKS/Other.epub',
          fileName: 'Other.epub',
          sourceUri: unchangedBook.sourceUri,
          fileSize: 9999,
          p: 10,
          t: 9000,
        },
        {
          bookId: 'bk-book-3',
          contentHash: 'f'.repeat(64),
          pathSuffix: 'BOOKS/Gone.epub',
          fileName: 'Gone.epub',
          sourceUri: historyOnlyBook.sourceUri,
          fileSize: 999,
          p: 0,
          t: 9000,
        },
      ];
      syncProvider.files.set(
        PROGRESS_INDEX_PATH,
        gzipSync(JSON.stringify({ entries: remoteEntries, tombstones: {} }))
      );
      const getFileMeta = vi.fn(async (relativePath: string): Promise<CloudFileEntry> =>
        relativePath === 'BOOKS/Dune.epub'
          ? {
              id: 'id:1',
              name: 'Dune.epub',
              relativePath,
              isFolder: false,
              size: newBytes.byteLength,
              mtime: 9999,
              eTag: 'rev-2-updated',
              providerHash: 'dbx-new-hash-2',
            }
          : {
              id: 'id:2',
              name: 'Other.epub',
              relativePath,
              isFolder: false,
              size: 4096,
              mtime: 5000,
              eTag: 'rev-1',
              providerHash: 'dbx-provider-hash-1',
            }
      );
      const downloadFileStream = vi.fn(
        async (_relativePath: string) =>
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(newBytes);
              controller.close();
            },
          })
      );
      const sourceProvider: BookSourceProvider = {
        sourceId: 'dropbox:default',
        providerType: 'dropbox',
        displayName: 'Dropbox',
        getAccountLabel: () => 'alex',
        async isAuthenticated() {
          return true;
        },
        async authenticate() {},
        async logout() {},
        async listDirectory() {
          return [];
        },
        getFileMeta,
        downloadFileStream,
      };

      const engine = new CloudSyncEngine({
        getSyncProvider: () => syncProvider,
        getBookSourceProviders: () => [sourceProvider],
        fileStore,
        compute: nodeCompute,
        reparseBook: vi.fn(async (target: BookMetadata): Promise<BookMetadata> => ({
          ...target,
          chapterCount: 10,
        })),
      });

      // A plain flush with a clean queue does not pull, so nothing is probed or downloaded.
      const plain = await engine.syncNow();
      expect(plain.outcome).toBe('noop-clean');
      expect(getFileMeta).not.toHaveBeenCalled();
      expect(downloadFileStream).not.toHaveBeenCalled();

      if (mode === 'local-retry') {
        getFileMeta.mockRejectedValueOnce(new Error('temporary network error'));
        expect((await engine.syncNow({ forcePull: true })).failedBookUpdates).toBe(1);
        expect(await fileStore.exists('raw_book_1')).toBe(true);
        expect(downloadFileStream).not.toHaveBeenCalled();
        getFileMeta.mockClear();
      }
      const pulled = await engine.syncNow({ forcePull: true });
      expect(pulled.outcome).toBe('synced');
      if (mode !== 'missing-hash') {
        expect((await getBookState(changedBook.pathHash))?.percent).toBe(
          mode === 'remote' ? 42 : 21
        );
      }
      expect(pulled.updatedBooks).toBe(1);
      expect(downloadFileStream.mock.calls.map(([path]) => path)).toEqual(['BOOKS/Dune.epub']);
      // Only the hash-changed cached book reaches the server: the unchanged
      // cached book costs no probe, and the history-only book is skipped.
      expect(getFileMeta.mock.calls.map(([path]) => path)).toEqual(['BOOKS/Dune.epub']);
      expect((await getBookMetadata(changedBook.pathHash))?.remoteEtag).toBe('rev-2-updated');
      expect((await getBookMetadata(unchangedBook.pathHash))?.remoteEtag).toBe('rev-1');
    }
  );

  async function absorbFixture(entryHash: string) {
    const syncProvider = createMemorySyncProvider(true);
    const fileStore = createMemoryFileStore();
    const newBytes = new TextEncoder().encode('New edition bytes');
    const winnerHash = await computeSampledContentHash(newBytes);
    await fileStore.writeBytes('raw_loser', new Uint8Array([1, 1, 1]));
    await fileStore.writeBytes('raw_winner', newBytes);
    const anchor = {
      chapterId: 'ch1',
      chapterIndex: 0,
      blockIndex: 1,
      charOffset: 2,
      contextBefore: 'a',
      contextAfter: 'b',
      globalPercent: 99.8,
      updatedAt: 8000,
    };
    await putBookMetadata(
      makeBook({
        pathHash: 'dup-legacy',
        relativePath: 'cloud/webdav:nas/Books/Same.zip::member.fb2',
        sourceUri: 'user@webdav:/Books/Same.zip::member.fb2',
        sourceId: 'webdav:nas',
        syncBookId: 'bk-shared',
        contentHash: 'a'.repeat(64),
        archiveInnerPath: 'member.fb2',
        fileName: 'member.fb2',
        title: 'Same',
        isPinned: true,
        lastOpenedAt: 8000,
        remoteEtag: 'rev-2',
        remoteSize: newBytes.byteLength,
        remoteMtime: 9000,
        chapterIds: ['ch1', 'ch2'],
        spineHrefs: ['ch1', 'ch2'],
        opfsKey: 'raw_loser',
        fileSize: 3,
      })
    );
    await putBookMetadata(
      makeBook({
        pathHash: 'dup-host',
        relativePath: 'cloud/webdav:nas@user~nas.example/Books/Same.zip::member.fb2',
        sourceUri: 'user~nas.example@webdav:/Books/Same.zip::member.fb2',
        sourceId: 'webdav:nas',
        syncBookId: 'bk-shared',
        contentHash: winnerHash,
        archiveInnerPath: 'member.fb2',
        fileName: 'member.fb2',
        title: 'Same',
        isPinned: false,
        lastOpenedAt: 9000,
        remoteEtag: 'rev-2',
        remoteSize: newBytes.byteLength,
        remoteMtime: 9000,
        chapterIds: ['ch1', 'ch2'],
        spineHrefs: ['ch1', 'ch2'],
        opfsKey: 'raw_winner',
        fileSize: newBytes.byteLength,
      })
    );
    await putBookState({
      pathHash: 'dup-host',
      updatedAt: 9000,
      percent: 99.8,
      anchor: { ...anchor, updatedAt: 9000 },
    });
    await putBookState({
      pathHash: 'dup-legacy',
      updatedAt: 8000,
      percent: 99.8,
      anchor,
      bookmarks: [{ id: 'loser-mark', label: 'L', createdAt: 7000, anchor }],
    });
    const remoteEntries: ProgressIndexEntry[] = [
      {
        bookId: 'bk-shared',
        contentHash: entryHash,
        pathSuffix: 'Books/Same.zip::member.fb2',
        fileName: 'member.fb2',
        sourceUri: 'user~nas.example@webdav:/Books/Same.zip::member.fb2',
        archiveInnerPath: 'member.fb2',
        fileSize: newBytes.byteLength,
        p: 99.8,
        t: 9000,
        stateUpdatedAt: 9000,
      },
    ];
    syncProvider.files.set(
      PROGRESS_INDEX_PATH,
      gzipSync(JSON.stringify({ entries: remoteEntries, tombstones: {} }))
    );
    const sourceProvider: BookSourceProvider = {
      sourceId: 'webdav:nas',
      providerType: 'webdav',
      displayName: 'NAS',
      getAccountLabel: () => 'user~nas.example',
      async isAuthenticated() {
        return true;
      },
      async authenticate() {},
      async logout() {},
      async listDirectory() {
        return [];
      },
      async getFileMeta(relativePath: string): Promise<CloudFileEntry> {
        return {
          id: 'id:1',
          name: 'Same.zip',
          relativePath,
          isFolder: false,
          size: newBytes.byteLength,
          mtime: 9000,
          eTag: 'rev-2',
          providerHash: 'ph2',
        };
      },
      async downloadFileStream() {
        return new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(newBytes);
            c.close();
          },
        });
      },
    };
    const engine = new CloudSyncEngine({
      getSyncProvider: () => syncProvider,
      getBookSourceProviders: () => [sourceProvider],
      fileStore,
      compute: nodeCompute,
      reparseBook: vi.fn(async (target: BookMetadata): Promise<BookMetadata> => ({ ...target })),
    });
    return { engine, fileStore, winnerHash };
  }

  it('absorbs a duplicate cached record into the same-bookId winner whose hash matches the index', async () => {
    const winnerHash = await computeSampledContentHash(
      new TextEncoder().encode('New edition bytes')
    );
    const { engine, fileStore } = await absorbFixture(winnerHash);
    rememberPdfPassword('dup-legacy', 'obsolete');
    await engine.syncNow({ forcePull: true });

    expect(await getBookMetadata('dup-legacy')).toBeUndefined();
    expect(await fileStore.exists('raw_loser')).toBe(false);
    expect(recallPdfPassword('dup-legacy')).toBeUndefined();
    const winner = await getBookMetadata('dup-host');
    expect(winner?.isPinned).toBe(true);
    expect(await fileStore.exists('raw_winner')).toBe(true);
    const winnerState = await getBookState('dup-host');
    expect(winnerState?.bookmarks?.map((b) => b.id)).toContain('loser-mark');
    // The shared index entry survives untouched: one entry, no tombstone.
    expect((await getPersistedProgressIndex()).map((e) => e.bookId)).toEqual(['bk-shared']);
    expect((await getPersistedTombstones())['bk-shared']).toBeUndefined();
  });

  it.each([false, true])(
    'checks text before merging across WebDAV hosts with a shared id (found: %s)',
    async (found) => {
      const hash = await computeSampledContentHash(new TextEncoder().encode('New edition bytes'));
      const { engine, fileStore } = await absorbFixture(hash);
      const old = (await getBookMetadata('dup-legacy'))!;
      const next = (await getBookMetadata('dup-host'))!;
      const state = (await getBookState(old.pathHash))!;
      await putBookMetadata({
        ...old,
        sourceUri: 'user~other.example@webdav:/Books/Same.zip::member.fb2',
      });
      await putBookMetadata({
        ...next,
        chapterIds: ['new', 'renamed'],
        totalChars: old.totalChars * 2,
      });
      await putBookState({
        ...state,
        updatedAt: 12000,
        anchor: {
          ...state.anchor!,
          contextBefore: 'the reading ',
          contextAfter: 'position',
          updatedAt: 12000,
        },
      });
      await putChaptersBatch([
        {
          pathHash: next.pathHash,
          chapterIndex: 1,
          chapterId: 'renamed',
          title: 'Renamed',
          html: found
            ? '<p data-block="0">the reading position</p>'
            : '<p data-block="0">different book</p>',
          blockCount: 1,
          cumulativeCharOffset: 10,
          charCount: 20,
        },
      ]);
      expect((await engine.syncNow({ forcePull: true })).outcome).toBe('synced');
      expect(await fileStore.exists('raw_loser')).toBe(!found);
      if (found)
        expect((await getBookState(next.pathHash))?.anchor).toMatchObject({
          chapterId: 'renamed',
          chapterIndex: 1,
          charOffset: 12,
        });
    }
  );

  it('retains the previous copy if its original anchor cannot be found in the winning edition', async () => {
    const hash = await computeSampledContentHash(new TextEncoder().encode('New edition bytes'));
    const { engine, fileStore } = await absorbFixture(hash);
    const winner = (await getBookMetadata('dup-host'))!;
    await putBookMetadata({ ...winner, chapterIds: ['renamed', 'ch2'] });
    await engine.syncNow({ forcePull: true });
    expect(await fileStore.exists('raw_loser')).toBe(true);
    expect((await getBookState('dup-legacy'))?.bookmarks?.[0]?.id).toBe('loser-mark');
  });

  it.each([true, false])(
    'retries duplicate merge after LRU eviction when space can be freed (%s)',
    async (canFree) => {
      const hash = await computeSampledContentHash(new TextEncoder().encode('New edition bytes'));
      const { engine, fileStore } = await absorbFixture(hash);
      if (canFree) {
        for (const [id, time] of [
          ['oldest', 10],
          ['newer', 20],
        ] as const) {
          await fileStore.writeBytes(id, new Uint8Array([1]));
          await putBookMetadata(
            makeBook({
              pathHash: id,
              opfsKey: id,
              isPinned: false,
              lastOpenedAt: time,
              relativePath: id,
              sourceId: undefined,
              sourceUri: undefined,
              syncBookId: id,
            })
          );
        }
      }
      let failed = false;
      const originalPut = IDBObjectStore.prototype.put;
      const spy = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (
        this: IDBObjectStore,
        value,
        key
      ) {
        if (
          !failed &&
          this.name === 'states' &&
          this.transaction.objectStoreNames.contains('assets')
        ) {
          failed = true;
          throw new DOMException('No space', 'QuotaExceededError');
        }
        return originalPut.call(this, value, key);
      });
      const log = vi.spyOn(console, 'error').mockImplementation(() => {});
      try {
        expect((await engine.syncNow({ forcePull: true })).outcome).toBe(
          canFree ? 'synced' : 'error'
        );
      } finally {
        spy.mockRestore();
        log.mockRestore();
      }
      expect(failed).toBe(true);
      if (canFree) {
        expect(await fileStore.exists('oldest')).toBe(false);
        expect(await fileStore.exists('newer')).toBe(true);
        expect(await fileStore.exists('raw_loser')).toBe(false);
        expect((await getBookMetadata('dup-host'))?.isPinned).toBe(true);
        expect((await getBookState('dup-host'))?.bookmarks?.[0]?.id).toBe('loser-mark');
        return;
      }
      expect((await getBookMetadata('dup-host'))?.isPinned).toBe(false);
      expect((await getBookMetadata('dup-legacy'))?.isPinned).toBe(true);
      expect((await getBookState('dup-legacy'))?.bookmarks?.[0]?.id).toBe('loser-mark');
      expect(await fileStore.exists('raw_loser')).toBe(true);
    }
  );

  it('uses chapter order and server modification time when comparing equivalent editions', async () => {
    const toc = ['One', 'Two'].map((title, chapterIndex) => ({
      title,
      id: title,
      chapterIndex,
      children: [],
    }));
    const old = makeBook({ toc, remoteMtime: 200 });
    expect(await isNewerBookEdition(old, { ...old, remoteMtime: 300 })).toBe(true);
    expect(await isNewerBookEdition(old, { ...old, remoteMtime: 100, lastOpenedAt: 9999 })).toBe(
      false
    );
    expect(
      await isNewerBookEdition(old, { ...old, remoteMtime: 300, toc: toc.slice().reverse() })
    ).toBe(false);
  });

  it('finds a full text anchor after chapter rename and id reuse, regardless of byte size', async () => {
    const old = makeBook({
      chapterCount: 1,
      chapterIds: ['sec-0'],
      totalChars: 1000,
      contentHash: 'old',
    });
    const next = makeBook({
      pathHash: 'new',
      chapterCount: 2,
      chapterIds: ['sec-0', 'renamed'],
      totalChars: 2000,
      fileSize: 10,
      contentHash: 'new',
    });
    const chapters = ['opening only', 'the opening words continue'].map((text, chapterIndex) => ({
      pathHash: next.pathHash,
      chapterId: next.chapterIds![chapterIndex]!,
      chapterIndex,
      title: 'Changed',
      html: '<p data-block="0">' + text + '</p>',
      blockCount: 1,
      cumulativeCharOffset: 0,
      charCount: text.length,
    }));
    await putChaptersBatch(chapters);
    const state = {
      pathHash: old.pathHash,
      updatedAt: 2,
      percent: 30,
      anchor: {
        chapterId: 'sec-0',
        chapterIndex: 0,
        blockIndex: 0,
        charOffset: 8,
        updatedAt: 2,
        globalPercent: 30,
        contextBefore: 'opening ',
        contextAfter: 'words continue',
      },
    };
    expect(await isNewerBookEdition(old, next, state)).toBe(true);
    expect(await isNewerBookEdition(old, { ...next, totalChars: 900, fileSize: 9000 }, state)).toBe(
      false
    );
    expect(recalculateBookStateAfterReplace(old, next, state, 3, chapters)?.anchor).toMatchObject({
      chapterId: 'renamed',
      chapterIndex: 1,
      charOffset: 12,
    });
  });

  it('keeps duplicate records when no record carries the index edition hash', async () => {
    const { engine, fileStore } = await absorbFixture('f'.repeat(64));
    await engine.syncNow({ forcePull: true });
    expect(await getBookMetadata('dup-legacy')).toBeDefined();
    expect(await getBookMetadata('dup-host')).toBeDefined();
    expect(await fileStore.exists('raw_loser')).toBe(true);
  });

  it('stores per-path directory listings locally in IndexedDB, evicts 404 prefixes, and purges by account', async () => {
    await putCachedDirectoryListing('dropbox:main', '', [
      { id: 'f1', name: 'SciFi', relativePath: 'SciFi', isFolder: true, size: 0, mtime: 10 },
    ]);
    await putCachedDirectoryListing('dropbox:main', '/SciFi/', [
      {
        id: 'b1',
        name: 'Dune.epub',
        relativePath: 'SciFi/Dune.epub',
        isFolder: false,
        size: 900,
        mtime: 20,
      },
    ]);
    await putCachedDirectoryListing('dropbox:main', 'SciFi/Sub', [
      {
        id: 'b2',
        name: 'Sub.fb2',
        relativePath: 'SciFi/Sub/Sub.fb2',
        isFolder: false,
        size: 400,
        mtime: 30,
      },
    ]);
    await putCachedDirectoryListing('webdav:nas', 'SciFi', [
      {
        id: 'w1',
        name: 'Other.fb2',
        relativePath: 'SciFi/Other.fb2',
        isFolder: false,
        size: 300,
        mtime: 40,
      },
    ]);

    expect((await getCachedDirectoryListing('dropbox:main', 'SciFi'))?.entries).toHaveLength(1);
    expect(await listCachedDirectoriesForAccount('dropbox:main')).toHaveLength(3);

    // 404 on 'SciFi' evicts both 'SciFi' and nested child 'SciFi/Sub', preserving root '' and other accounts
    await evictDirectoryCachePrefix('dropbox:main', 'SciFi');
    expect(await getCachedDirectoryListing('dropbox:main', 'SciFi')).toBeNull();
    expect(await getCachedDirectoryListing('dropbox:main', 'SciFi/Sub')).toBeNull();
    expect(await getCachedDirectoryListing('dropbox:main', '')).not.toBeNull();
    expect(await getCachedDirectoryListing('webdav:nas', 'SciFi')).not.toBeNull();

    // Account purge deletes all cached listings for 'webdav:nas' without affecting 'dropbox:main'
    await purgeAccountDirectoryCache('webdav:nas');
    expect(await getCachedDirectoryListing('webdav:nas', 'SciFi')).toBeNull();
    expect(await getCachedDirectoryListing('dropbox:main', '')).not.toBeNull();
  });

  it('writes progress-index.json.gz and settings.json via real DropboxProvider SyncProvider', async () => {
    const uploadedPaths: Array<{ path: string; contentType: string | null }> = [];
    const remoteFiles = new Map<string, Uint8Array>();

    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      if (url === 'https://content.dropboxapi.com/2/files/download') {
        const arg = JSON.parse(headers.get('Dropbox-API-Arg') ?? '{}') as { path: string };
        const val = remoteFiles.get(arg.path);
        if (!val) {
          return new Response(JSON.stringify({ error_summary: 'path/not_found/.' }), {
            status: 409,
          });
        }
        return new Response(new Uint8Array(val), { status: 200 });
      }
      if (url === 'https://content.dropboxapi.com/2/files/upload') {
        const arg = JSON.parse(headers.get('Dropbox-API-Arg') ?? '{}') as {
          path: string;
          mode: string;
        };
        expect(arg.mode).toBe(arg.path.endsWith(PROGRESS_INDEX_PATH) ? 'add' : 'overwrite');
        expect(arg.path.startsWith('/.cloudreader/')).toBe(true);
        expect(arg.path.includes('//')).toBe(false);
        uploadedPaths.push({ path: arg.path, contentType: headers.get('Content-Type') });
        remoteFiles.set(arg.path, new Uint8Array(init?.body as Uint8Array));
        return new Response(JSON.stringify({ name: arg.path }), { status: 200 });
      }
      throw new Error(`Unexpected Dropbox call: ${url}`);
    });

    const { DropboxProvider } = await import('@/storage/dropbox/DropboxProvider');
    const dbxProvider = new DropboxProvider({
      appKey: 'app-key',
      fetchFn: fetchMock,
      tokenStorage: createMemoryKV({
        'folio-reader:dropbox:tokens:dropbox:default': JSON.stringify({
          accessToken: 'valid-token',
          expiresAt: 9_999_999_999,
        }),
      }),
      pkceStorage: createMemoryKV(),
      now: () => 1_000,
    });

    const fileStore = createMemoryFileStore();
    await fileStore.writeBytes('raw_book_1', new Uint8Array([9, 8, 7]));
    const book = makeBook({ syncBookId: 'bk_dbx_sync_1' });
    await putBookMetadata(book);
    await putBookState({
      pathHash: book.pathHash,
      updatedAt: 5000,
      percent: 12.5,
      syncBookId: 'bk_dbx_sync_1',
    });

    const engine = new CloudSyncEngine({
      getSyncProvider: () => dbxProvider,
      fileStore,
      compute: nodeCompute,
      now: () => 88_000,
    });
    await engine.markBookStateDirty(book.pathHash);
    await engine.markSettingsDirty();

    const res = await engine.syncNow({ forcePull: true });
    expect(res.outcome).toBe('synced');
    expect(res.lastSyncAt).toBe(88_000);
    expect(uploadedPaths.map((u) => u.path)).toEqual([
      '/.cloudreader/progress-index.json.gz',
      '/.cloudreader/settings.json',
    ]);
    expect(uploadedPaths.every((u) => u.contentType === 'application/octet-stream')).toBe(true);
  });

  it('fullPush uploads pre-existing local book states with clean case-preserving relativePath and pulls them on a second device', async () => {
    const syncProvider = createMemorySyncProvider(true);
    const fileStoreA = createMemoryFileStore();
    await fileStoreA.writeBytes('raw_pre_local', new Uint8Array([1, 2, 3]));
    await fileStoreA.writeBytes('raw_pre_cloud', new Uint8Array([4, 5, 6]));

    // Seed Device A BEFORE any sync provider was connected (empty syncQueue).
    const preLocalBook = makeBook({
      pathHash: 'pre_local_hash',
      relativePath: 'local/PreExisting.fb2',
      fileName: 'PreExisting.fb2',
      title: 'Pre-Existing Local Book',
      sourceId: undefined,
      sourceUri: undefined,
      providerHash: undefined,
      remoteEtag: undefined,
      syncBookId: undefined,
      contentHash: 'hash-pre-local',
      lastOpenedAt: 4_000,
    });
    const preCloudBook = makeBook({
      pathHash: 'pre_cloud_hash',
      relativePath: 'cloud/dropbox:default/SciFi/CaseSensitive Book.fb2',
      fileName: 'CaseSensitive Book.fb2',
      title: 'Case Sensitive Cloud Book',
      sourceId: 'dropbox:default',
      sourceUri: 'dropbox:/cloud/dropbox:default/SciFi/CaseSensitive Book.fb2',
      providerHash: 'dbx-hash-pre-cloud',
      syncBookId: undefined,
      contentHash: 'hash-pre-cloud',
      lastOpenedAt: 6_000,
    });
    await putBookMetadata(preLocalBook);
    await putBookMetadata(preCloudBook);
    await putBookState({ pathHash: preLocalBook.pathHash, updatedAt: 4_500, percent: 28.4 });
    await putBookState({ pathHash: preCloudBook.pathHash, updatedAt: 6_500, percent: 61.2 });
    await clearSyncQueue();

    const synced = loadSyncedSettings();
    saveSyncedSettings({
      ...synced,
      typography: { ...synced.typography, body: { ...synced.typography.body, italic: true } },
    });

    const engineA = new CloudSyncEngine({
      getSyncProvider: () => syncProvider,
      fileStore: fileStoreA,
      compute: nodeCompute,
      now: () => 90_000,
    });

    const pushRes = await engineA.syncNow({ forcePull: true, fullPush: true });
    expect(pushRes.outcome).toBe('synced');
    expect(pushRes.syncedBooks).toBe(2);
    expect(pushRes.conflicts).toBe(0);
    const uploaded = JSON.parse(
      new TextDecoder().decode(syncProvider.files.get(SYNC_SETTINGS_PATH)!)
    ) as RemoteSettingsFile;
    expect(uploaded.settings.typography.body.italic).toBe(true);

    const rawIdx = syncProvider.files.get(PROGRESS_INDEX_PATH)!;
    const idxPayload = JSON.parse(
      new TextDecoder().decode(await nodeCompute.gzipDecompress(rawIdx))
    ) as ProgressIndexEntry[];
    expect(idxPayload).toHaveLength(2);
    const syncedCloudEntry = idxPayload.find((i) => i.fileName === 'casesensitive book.fb2');
    expect(syncedCloudEntry).toBeDefined();
    expect(syncedCloudEntry!.sourceUri).toBe('dropbox:/SciFi/CaseSensitive Book.fb2');
    expect(syncedCloudEntry!.pathSuffix).toBe('scifi/casesensitive book.fb2');
    expect(syncedCloudEntry!.sourceUri).not.toContain('cloud/dropbox:default');

    // Second device with empty local DB pulls both entries and the synced font style.
    await clearFolioDBDataForTests();
    resetFolioDBForTests();
    resetAllSettingsToDefaults();
    await clearSyncQueue();
    const engineB = new CloudSyncEngine({
      getSyncProvider: () => syncProvider,
      fileStore: createMemoryFileStore(),
      compute: nodeCompute,
      now: () => 95_000,
    });
    const pullRes = await engineB.syncNow({ forcePull: true, fullPush: true });
    expect(pullRes.outcome).toBe('synced');
    expect(pullRes.pulledBooks).toBe(2);
    expect(loadSyncedSettings().typography.body.italic).toBe(true);
    const pulledIndex = await engineB.getCachedOrLoadProgressIndex();
    expect(pulledIndex).toHaveLength(2);
    expect(pulledIndex[0]!.sourceUri).toBe('dropbox:/SciFi/CaseSensitive Book.fb2');
  });

  it('openOrCacheCloudBook and readRemoteProgressIndex strip legacy cloud/<sourceId>/ prefix while preserving case', async () => {
    const fileStore = createMemoryFileStore();
    setPlatformFileStore(fileStore);

    const sampleFb2 = `<?xml version="1.0" encoding="utf-8"?>
<FictionBook xmlns="http://www.gribuser.ru/xml/fictionbook/2.0">
  <description><title-info>
    <author><first-name>Frank</first-name><last-name>Herbert</last-name></author>
    <book-title>Dune Messiah</book-title>
  </title-info></description>
  <body><section><title><p>Chapter 1</p></title><p>Hello desert world.</p></section></body>
</FictionBook>`;

    const requestedDownloadPaths: string[] = [];
    const sourceProvider: BookSourceProvider = {
      sourceId: 'dropbox:second',
      providerType: 'dropbox',
      displayName: 'Dropbox (second)',
      async isAuthenticated() {
        return true;
      },
      async authenticate() {},
      async logout() {},
      async listDirectory() {
        return [];
      },
      async getFileMeta() {
        return null;
      },
      async downloadFileStream(relativePath) {
        requestedDownloadPaths.push(relativePath);
        const bytes = new TextEncoder().encode(sampleFb2);
        return new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(bytes);
            controller.close();
          },
        });
      },
    };

    const result = await openOrCacheCloudBook({
      sourceProvider,
      entry: {
        id: 'id:legacy-1',
        name: 'Dune Messiah.fb2',
        relativePath: 'cloud/dropbox:default/Nested Folder/Dune Messiah.fb2',
        isFolder: false,
        size: sampleFb2.length,
        mtime: 1000,
      },
    });

    expect(result.kind).toBe('book');
    expect(requestedDownloadPaths).toEqual(['Nested Folder/Dune Messiah.fb2']);
    if (result.kind === 'book') {
      expect(result.metadata.relativePath).toBe(
        'cloud/dropbox:second/Nested Folder/Dune Messiah.fb2'
      );
      expect(result.metadata.sourceUri).toBe('dropbox:/Nested Folder/Dune Messiah.fb2');
    }

    // Legacy remote progress-index.json.gz entries are also cleaned defensively when read.
    const syncProvider = createMemorySyncProvider(true);
    await syncProvider.writeSyncFile(
      PROGRESS_INDEX_PATH,
      await nodeCompute.gzipCompress(
        new TextEncoder().encode(
          JSON.stringify([
            {
              bookId: 'bk_legacy_1',
              contentHash: 'ch-legacy-1',
              pathSuffix: 'cloud/dropbox:default/nested folder/legacy book.fb2',
              fileName: 'legacy book.fb2',
              sourceId: 'dropbox:default',
              sourceUri: 'alex@dropbox:/cloud/dropbox:default/Nested Folder/Legacy Book.fb2',
              title: 'Legacy Book',
              p: 12,
              t: 5000,
            },
          ] satisfies ProgressIndexEntry[])
        )
      )
    );
    const engine = new CloudSyncEngine({
      getSyncProvider: () => syncProvider,
      fileStore,
      compute: nodeCompute,
    });
    const cleanedIndex = await engine.readRemoteProgressIndex(syncProvider);
    expect(cleanedIndex[0]!.pathSuffix).toBe('nested folder/legacy book.fb2');
    expect(cleanedIndex[0]!.sourceUri).toBe('alex@dropbox:/Nested Folder/Legacy Book.fb2');
  });

  it('propagates history deletion tombstones across devices without resurrection and clears tombstone on re-open', async () => {
    const syncProvider = createMemorySyncProvider(true);

    // 1. Device A creates and syncs bk_tomb_1 at t = 4000
    let clockA = 4_000;
    const fileStoreA = createMemoryFileStore();
    await fileStoreA.writeBytes('raw_tomb_a', new Uint8Array([1, 2, 3]));
    const bookA = makeBook({
      pathHash: 'hash_tomb_a',
      syncBookId: 'bk_tomb_1',
      contentHash: 'content_tomb_1',
      title: 'Ephemeral Tale',
      lastOpenedAt: 4_000,
    });
    await putBookMetadata(bookA);
    await putBookState({
      pathHash: bookA.pathHash,
      updatedAt: 4_000,
      percent: 25,
      syncBookId: 'bk_tomb_1',
    });

    const engineA = new CloudSyncEngine({
      getSyncProvider: () => syncProvider,
      fileStore: fileStoreA,
      compute: nodeCompute,
      now: () => clockA,
    });
    await engineA.markBookStateDirty(bookA.pathHash);
    expect((await engineA.syncNow()).outcome).toBe('synced');
    expect((await engineA.readRemoteProgressIndex(syncProvider)).map((e) => e.bookId)).toEqual([
      'bk_tomb_1',
    ]);

    // 2. Back on Device A: user removes bk_tomb_1 from history at t = 5000
    clockA = 5_000;
    await engineA.removeBookFromHistory({ bookId: 'bk_tomb_1' });
    await deleteBookContentData(bookA.pathHash);
    await deleteBookState(bookA.pathHash);

    const rawAfterDelete = syncProvider.files.get(PROGRESS_INDEX_PATH)!;
    const idxAfterDelete = JSON.parse(
      new TextDecoder().decode(await nodeCompute.gzipDecompress(rawAfterDelete))
    ) as RemoteProgressIndexFile;
    expect(idxAfterDelete.entries).toHaveLength(0);
    expect(idxAfterDelete.tombstones).toEqual({ bk_tomb_1: 5_000 } satisfies DeletionTombstones);

    // 3. Switch to clean Device B holding an older offline copy (lastOpenedAt = 4000 < 5000) and NO local tombstones
    await clearFolioDBDataForTests();
    expect(await getPersistedTombstones()).toEqual({});

    const fileStoreB = createMemoryFileStore();
    await fileStoreB.writeBytes('raw_tomb_b', new Uint8Array([1, 2, 3]));
    const bookB = makeBook({
      pathHash: 'hash_tomb_b',
      opfsKey: 'raw_tomb_b',
      syncBookId: 'bk_tomb_1',
      contentHash: 'content_tomb_1',
      title: 'Ephemeral Tale',
      lastOpenedAt: 4_000,
    });
    await putBookMetadata(bookB);
    await putBookState({
      pathHash: bookB.pathHash,
      updatedAt: 4_000,
      percent: 25,
      syncBookId: 'bk_tomb_1',
    });

    // 4. Device B syncs (even with an older pending push at t = 4000) -> deletes locally, does NOT resurrect!
    const engineB = new CloudSyncEngine({
      getSyncProvider: () => syncProvider,
      fileStore: fileStoreB,
      compute: nodeCompute,
      now: () => 5_500,
    });
    await engineB.markBookStateDirty(bookB.pathHash);
    const resB = await engineB.syncNow({ forcePull: true });
    expect(resB.outcome).toBe('synced');
    expect(await getBookMetadata(bookB.pathHash)).toBeUndefined();
    expect(await getBookState(bookB.pathHash)).toBeUndefined();
    expect((await listBooks()).some((b) => b.syncBookId === 'bk_tomb_1')).toBe(false);
    expect(await engineB.getCachedOrLoadProgressIndex()).toHaveLength(0);
    expect(await getPersistedTombstones()).toEqual({ bk_tomb_1: 5_000 });

    // 5. Device B re-opens the same book later at t = 7000 (> 5000) -> tombstone clears cleanly across devices!
    await fileStoreB.writeBytes('raw_tomb_b', new Uint8Array([1, 2, 3]));
    await putBookMetadata({ ...bookB, lastOpenedAt: 7_000 });
    await putBookState({
      pathHash: bookB.pathHash,
      updatedAt: 7_000,
      percent: 5,
      syncBookId: 'bk_tomb_1',
    });
    await engineB.markBookStateDirty(bookB.pathHash);
    const resReopen = await engineB.syncNow();
    expect(resReopen.outcome).toBe('synced');
    expect(resReopen.syncedBooks).toBe(1);
    expect(await getPersistedTombstones()).toEqual({});
    const indexAfterReopen = await engineB.readRemoteProgressIndex(syncProvider);
    expect(indexAfterReopen.map((r) => r.bookId)).toEqual(['bk_tomb_1']);
  });

  it('prunes old unpinned history entries cleanly while recording tombstones and preserving recent items', async () => {
    const syncProvider = createMemorySyncProvider(true);
    const nowTs = 2_000_000_000_000;
    const oneYearMs = 365 * 24 * 60 * 60 * 1000;

    await syncProvider.writeSyncFile(
      PROGRESS_INDEX_PATH,
      await nodeCompute.gzipCompress(
        new TextEncoder().encode(
          JSON.stringify([
            {
              bookId: 'bk_very_old',
              contentHash: 'h-old',
              pathSuffix: 'old.fb2',
              fileName: 'old.fb2',
              title: 'Very Old Book',
              p: 15,
              t: nowTs - oneYearMs - 10_000,
            },
            {
              bookId: 'bk_recent_keep',
              contentHash: 'h-new',
              pathSuffix: 'new.fb2',
              fileName: 'new.fb2',
              title: 'Recent Book',
              p: 45,
              t: nowTs - 10_000,
            },
          ] satisfies ProgressIndexEntry[])
        )
      )
    );

    const engine = new CloudSyncEngine({
      getSyncProvider: () => syncProvider,
      fileStore: createMemoryFileStore(),
      compute: nodeCompute,
      now: () => nowTs,
    });
    expect((await engine.syncNow({ forcePull: true })).outcome).toBe('synced');

    await putCoverThumbnail({
      bookId: 'bk_very_old',
      blob: new Blob([new Uint8Array([1, 2, 3])], { type: 'image/webp' }),
      mimeType: 'image/webp',
      width: 100,
      height: 150,
      updatedAt: nowTs - oneYearMs - 10_000,
    });
    await putCoverThumbnail({
      bookId: 'bk_recent_keep',
      blob: new Blob([new Uint8Array([4, 5, 6])], { type: 'image/webp' }),
      mimeType: 'image/webp',
      width: 100,
      height: 150,
      updatedAt: nowTs - 10_000,
    });

    const pruneRes = await engine.pruneOldHistoryEntries(oneYearMs);
    expect(pruneRes.removedCount).toBe(1);
    const remaining = await engine.getCachedOrLoadProgressIndex();
    expect(remaining.map((r) => r.bookId)).toEqual(['bk_recent_keep']);
    expect(await getPersistedTombstones()).toEqual({ bk_very_old: nowTs });
    expect(await getCoverThumbnail('bk_very_old')).toBeUndefined();
    expect(await getCoverThumbnail('bk_recent_keep')).toBeDefined();

    // Tombstone sync propagation on another device also deletes its local thumbnail
    await putCoverThumbnail({
      bookId: 'bk_recent_keep',
      blob: new Blob([new Uint8Array([4, 5, 6])], { type: 'image/webp' }),
      mimeType: 'image/webp',
      width: 100,
      height: 150,
      updatedAt: nowTs - 10_000,
    });
    await engine.removeBookFromHistory({ bookId: 'bk_recent_keep' });
    expect(await getCoverThumbnail('bk_recent_keep')).toBeUndefined();
  });

  it('switchSyncBackend upload-local & start-empty handle empty Cloud B cleanly without false 3-way deletions', async () => {
    const providerA = {
      ...createMemorySyncProvider(true),
      sourceId: 'dropbox:acctA',
      displayName: 'Dropbox A',
    };
    const providerB = {
      ...createMemorySyncProvider(true),
      sourceId: 'webdav:acctB',
      displayName: 'WebDAV B',
    };
    const fileStore = createMemoryFileStore();
    await fileStore.writeBytes('raw_cached_1', new Uint8Array([1, 2, 3]));

    const cachedBook = makeBook({
      pathHash: 'hash_cached_a',
      opfsKey: 'raw_cached_1',
      syncBookId: 'bk_cached_a',
      contentHash: 'content_cached_a',
      title: 'Cached Book A',
      lastOpenedAt: 5_000,
    });
    await putBookMetadata(cachedBook);
    await putBookState({
      pathHash: cachedBook.pathHash,
      updatedAt: 5_500,
      percent: 44,
      syncBookId: 'bk_cached_a',
    });

    const remoteAEntries: ProgressIndexEntry[] = [
      {
        bookId: 'bk_remote_only_a',
        contentHash: 'hash-remote-only-a',
        pathSuffix: 'books/hyperion.epub',
        fileName: 'hyperion.epub',
        sourceUri: 'alex@dropbox:/books/hyperion.epub',
        title: 'Hyperion',
        p: 72.5,
        t: 9_000,
      },
      {
        bookId: 'bk_cached_a',
        contentHash: 'content_cached_a',
        pathSuffix: 'books/dune.epub',
        fileName: 'dune.epub',
        sourceUri: 'alex@dropbox:/BOOKS/Dune.epub',
        title: 'Cached Book A',
        p: 44,
        t: 5_500,
      },
    ];
    await providerA.writeSyncFile(
      PROGRESS_INDEX_PATH,
      await nodeCompute.gzipCompress(new TextEncoder().encode(JSON.stringify(remoteAEntries)))
    );

    let activeBackendId = 'dropbox:acctA';
    let activeProvider: SyncProvider = providerA;
    let fakeClock = 20_000;
    const engine = new CloudSyncEngine({
      getSyncProvider: () => activeProvider,
      getActiveSyncSourceId: () => activeBackendId,
      fileStore,
      compute: nodeCompute,
      now: () => fakeClock,
    });

    expect((await engine.syncNow({ forcePull: true })).outcome).toBe('synced');
    const curSynced = loadSyncedSettings();
    saveSyncedSettings({
      ...curSynced,
      typography: {
        ...curSynced.typography,
        body: { ...curSynced.typography.body, lineHeight: 1.55 },
      },
    });

    withCreateOnlyHistory(providerB);
    // Probe empty B -> hasRemoteData === false
    const probeB = await engine.probeSyncBackend(providerB, 'webdav:acctB');
    expect(probeB.hasRemoteData).toBe(false);
    expect(probeB.remoteEntryCount).toBe(0);

    // 1. upload-local preserves remote-only + cached entries & settings and uploads to empty B
    fakeClock = 30_000;
    const uploadRes = await engine.switchSyncBackend(providerB, 'upload-local', {
      backendId: 'webdav:acctB',
      preloadedProbe: probeB,
    });
    expect(uploadRes.outcome).toBe('synced');
    expect((await getPersistedProgressIndex()).map((e) => e.bookId)).toEqual([
      'bk_remote_only_a',
      'bk_cached_a',
    ]);
    expect((await engine.readRemoteProgressIndex(providerB)).map((e) => e.bookId)).toEqual([
      'bk_remote_only_a',
      'bk_cached_a',
    ]);
    const uploadedSettings = JSON.parse(
      new TextDecoder().decode(providerB.files.get(SYNC_SETTINGS_PATH)!)
    ) as RemoteSettingsFile;
    expect(uploadedSettings.settings.typography.body.lineHeight).toBe(1.55);
    expect((await getSyncBackendBaseline('webdav:acctB'))?.lastSyncAt).toBe(30_000);

    // 2. start-empty on fresh empty C clears remote-only entries locally while preserving cached books and leaving C empty
    const providerC = {
      ...createMemorySyncProvider(true),
      sourceId: 'webdav:acctC',
      displayName: 'WebDAV C',
    };
    fakeClock = 35_000;
    const emptyRes = await engine.switchSyncBackend(providerC, 'start-empty', {
      backendId: 'webdav:acctC',
    });
    expect(emptyRes.outcome).toBe('synced');
    expect(providerC.files.size).toBe(0);
    expect((await getPersistedProgressIndex()).map((e) => e.bookId)).toEqual(['bk_cached_a']);
    expect(await getBookMetadata(cachedBook.pathHash)).toBeDefined();
    expect((await getSyncBackendBaseline('webdav:acctC'))?.entries).toEqual([]);
  });

  it('switchSyncBackend merge, use-local, and use-cloud execute populated Cloud B transitions accurately', async () => {
    const providerA = {
      ...createMemorySyncProvider(true),
      sourceId: 'dropbox:acctA',
      displayName: 'Dropbox A',
    };
    const providerB = {
      ...createMemorySyncProvider(true),
      sourceId: 'webdav:acctB',
      displayName: 'WebDAV B',
    };
    const fileStore = createMemoryFileStore();
    await fileStore.writeBytes('raw_cached_local', new Uint8Array([9, 9, 9]));

    const cachedBook = makeBook({
      pathHash: 'hash_cached_local',
      opfsKey: 'raw_cached_local',
      syncBookId: 'bk_physically_cached',
      contentHash: 'content_physically_cached',
      title: 'Physically Cached Book',
      lastOpenedAt: 6_000,
    });
    await putBookMetadata(cachedBook);
    await putBookState({
      pathHash: cachedBook.pathHash,
      updatedAt: 6_000,
      percent: 33.3,
      syncBookId: 'bk_physically_cached',
    });

    const initialLocal: ProgressIndexEntry[] = [
      {
        bookId: 'bk_local_only',
        contentHash: 'h-local-only',
        pathSuffix: 'old/localonly.fb2',
        fileName: 'localonly.fb2',
        title: 'Local Only',
        p: 80,
        t: 15_000,
      },
      {
        bookId: 'bk_physically_cached',
        contentHash: 'content_physically_cached',
        pathSuffix: 'books/dune.epub',
        fileName: 'dune.epub',
        title: 'Physically Cached Book',
        p: 33.3,
        t: 6_000,
      },
    ];
    await putPersistedProgressIndex(initialLocal);

    const newRemoteEntries: ProgressIndexEntry[] = [
      {
        bookId: 'bk_from_b',
        contentHash: 'h-b-1',
        pathSuffix: 'nas/newbook.epub',
        fileName: 'newbook.epub',
        sourceUri: 'nas@webdav:/nas/newbook.epub',
        title: 'Book From B',
        p: 19,
        t: 12_000,
      },
    ];
    await providerB.writeSyncFile(
      PROGRESS_INDEX_PATH,
      await nodeCompute.gzipCompress(new TextEncoder().encode(JSON.stringify(newRemoteEntries)))
    );
    const curRemoteBase = loadSyncedSettings();
    const remoteBSettings: RemoteSettingsFile = {
      updatedAt: 2_000,
      settings: {
        ...curRemoteBase,
        typography: {
          ...curRemoteBase.typography,
          body: { ...curRemoteBase.typography.body, lineHeight: 1.45 },
        },
      },
    };
    await providerB.writeSyncFile(
      SYNC_SETTINGS_PATH,
      new TextEncoder().encode(JSON.stringify(remoteBSettings))
    );
    saveSyncedSettings({
      ...curRemoteBase,
      typography: {
        ...curRemoteBase.typography,
        body: { ...curRemoteBase.typography.body, lineHeight: 1.65 },
      },
    });

    const engine = new CloudSyncEngine({
      getSyncProvider: () => providerA,
      getActiveSyncSourceId: () => 'dropbox:acctA',
      fileStore,
      compute: nodeCompute,
      now: () => 40_000,
    });

    const probeB = await engine.probeSyncBackend(providerB, 'webdav:acctB');
    expect(probeB.hasRemoteData).toBe(true);
    expect(probeB.remoteEntryCount).toBe(1);

    // 1. use-cloud replaces remote-only entries while preserving physically cached books & applying B's settings
    const cloudRes = await engine.switchSyncBackend(providerB, 'use-cloud', {
      backendId: 'webdav:acctB',
      preloadedProbe: probeB,
    });
    expect(cloudRes.outcome).toBe('synced');
    const afterCloudIds = (await getPersistedProgressIndex()).map((e) => e.bookId);
    expect(afterCloudIds).not.toContain('bk_local_only');
    expect(afterCloudIds).toContain('bk_from_b');
    expect(afterCloudIds).toContain('bk_physically_cached');
    expect(await getBookMetadata(cachedBook.pathHash)).toBeDefined();
    expect(loadSyncedSettings().typography.body.lineHeight).toBe(1.45);

    // 2. merge unions local + remote and uploads merged result
    await putPersistedProgressIndex([
      ...initialLocal,
      {
        bookId: 'bk_extra_local',
        contentHash: 'h-extra',
        pathSuffix: 'books/extra.fb2',
        fileName: 'extra.fb2',
        title: 'Extra',
        p: 10,
        t: 16_000,
      },
    ]);
    await providerB.writeSyncFile(
      PROGRESS_INDEX_PATH,
      gzipSync(
        JSON.stringify([...newRemoteEntries, { ...newRemoteEntries[0], bookId: 'after-probe' }])
      )
    );
    const mergeRes = await engine.switchSyncBackend(providerB, 'merge', {
      preloadedProbe: probeB,
      backendId: 'webdav:acctB',
    });
    expect(mergeRes.outcome).toBe('synced');
    const remoteAfterMerge = (await engine.readRemoteProgressIndex(providerB)).map((e) => e.bookId);
    expect(remoteAfterMerge).toContain('bk_from_b');
    expect(remoteAfterMerge).toContain('bk_extra_local');
    expect(remoteAfterMerge).toContain('after-probe');
    expect(remoteAfterMerge).toContain('bk_physically_cached');

    // 3. use-local overwrites Cloud B with current local history & settings
    await putPersistedProgressIndex(initialLocal);
    saveSyncedSettings({
      ...curRemoteBase,
      typography: {
        ...curRemoteBase.typography,
        body: { ...curRemoteBase.typography.body, lineHeight: 1.75 },
      },
    });
    const useLocalRes = await engine.switchSyncBackend(providerB, 'use-local', {
      backendId: 'webdav:acctB',
    });
    expect(useLocalRes.outcome).toBe('synced');
    const remoteAfterUseLocal = (await engine.readRemoteProgressIndex(providerB)).map(
      (e) => e.bookId
    );
    expect(remoteAfterUseLocal).toEqual(['bk_local_only', 'bk_physically_cached']);
    const overwrittenSettings = JSON.parse(
      new TextDecoder().decode(providerB.files.get(SYNC_SETTINGS_PATH)!)
    ) as RemoteSettingsFile;
    expect(overwrittenSettings.settings.typography.body.lineHeight).toBe(1.75);
  });

  it('isolates baselines across A -> Local -> A and A -> B -> A, and cleans only removed account baseline', async () => {
    const providerA = {
      ...createMemorySyncProvider(true),
      sourceId: 'dropbox:isoA',
      displayName: 'Backend A',
    };
    const providerB = {
      ...createMemorySyncProvider(true),
      sourceId: 'webdav:isoB',
      displayName: 'Backend B',
    };

    const entryA: ProgressIndexEntry = {
      bookId: 'bk_iso_a',
      contentHash: 'hash-iso-a',
      pathSuffix: 'books/a.fb2',
      fileName: 'a.fb2',
      title: 'Book A',
      p: 55,
      t: 10_000,
    };
    const entryB: ProgressIndexEntry = {
      bookId: 'bk_iso_b',
      contentHash: 'hash-iso-b',
      pathSuffix: 'books/b.fb2',
      fileName: 'b.fb2',
      title: 'Book B',
      p: 20,
      t: 11_000,
    };
    await providerA.writeSyncFile(
      PROGRESS_INDEX_PATH,
      await nodeCompute.gzipCompress(new TextEncoder().encode(JSON.stringify([entryA])))
    );
    await providerB.writeSyncFile(
      PROGRESS_INDEX_PATH,
      await nodeCompute.gzipCompress(new TextEncoder().encode(JSON.stringify([entryB])))
    );

    const store = new ConnectionStore({
      storage: createMemoryKV(),
      sessionStorage: createMemoryKV(),
      providerFactoryOptions: {
        tokenStorage: createMemoryKV(),
        pkceStorage: createMemoryKV(),
      },
    });
    store.upsertDropboxConnection({
      sourceId: 'dropbox:isoA',
      displayName: 'Backend A',
      appKey: 'key-a',
      booksSubfolder: '',
    });
    store.upsertWebDavConnection({
      sourceId: 'webdav:isoB',
      displayName: 'Backend B',
      baseUrl: 'https://nas.example.com/dav',
      booksRootPath: '',
      auth: { type: 'none' },
    });
    store.setActiveSyncSourceId('dropbox:isoA');

    let currentBackendId: string | null = 'dropbox:isoA';
    let currentProvider: SyncProvider | null = providerA;
    let clock = 50_000;

    const engine = new CloudSyncEngine({
      getSyncProvider: () => currentProvider,
      getActiveSyncSourceId: () => currentBackendId,
      fileStore: createMemoryFileStore(),
      compute: nodeCompute,
      now: () => clock,
    });

    // 1. A synced -> baseline A exists
    expect((await engine.syncNow({ forcePull: true })).outcome).toBe('synced');
    expect((await getSyncBackendBaseline('dropbox:isoA'))?.lastSyncAt).toBe(50_000);

    // 2. A -> Local -> A: switching to Local preserves progressIndex AND baseline A
    currentBackendId = null;
    currentProvider = null;
    await engine.notifySyncBackendChanged(null);
    expect((await getPersistedProgressIndex()).map((e) => e.bookId)).toEqual(['bk_iso_a']);
    expect((await getSyncBackendBaseline('dropbox:isoA'))?.lastSyncAt).toBe(50_000);

    currentBackendId = 'dropbox:isoA';
    currentProvider = providerA;
    clock = 55_000;
    await engine.notifySyncBackendChanged('dropbox:isoA');
    expect(engine.getStatus().lastSyncAt).toBe(50_000);
    expect((await engine.syncNow({ forcePull: true })).outcome).toBe('synced');
    expect((await getSyncBackendBaseline('dropbox:isoA'))?.lastSyncAt).toBe(55_000);

    // 3. A -> B -> A: switching to unbaselined B unions entries; baselines remain isolated
    currentBackendId = 'webdav:isoB';
    currentProvider = providerB;
    clock = 60_000;
    expect((await engine.syncNow({ forcePull: true })).outcome).toBe('synced');
    expect((await getPersistedProgressIndex()).map((e) => e.bookId)).toEqual([
      'bk_iso_b',
      'bk_iso_a',
    ]);
    expect((await getSyncBackendBaseline('dropbox:isoA'))?.lastSyncAt).toBe(55_000);
    expect((await getSyncBackendBaseline('webdav:isoB'))?.lastSyncAt).toBe(60_000);

    // 4. Removing active sync account B falls back to Local-only cleanly and removes ONLY B's baseline
    store.setActiveSyncSourceId('webdav:isoB');
    await putSyncBackendBaseline({
      backendId: 'dropbox:isoA',
      entries: [entryA],
      tombstones: {},
      lastSyncAt: 55_000,
    });
    await store.removeConnection('webdav:isoB');
    expect(store.getActiveSyncSourceId()).toBeNull();
    expect(await getSyncBackendBaseline('webdav:isoB')).toBeNull();
    expect((await getSyncBackendBaseline('dropbox:isoA'))?.lastSyncAt).toBe(55_000);
    expect((await getPersistedProgressIndex()).map((e) => e.bookId)).toEqual([
      'bk_iso_b',
      'bk_iso_a',
    ]);
  });

  it('probeSyncBackend surfaces CloudStorageError on auth/network failure', async () => {
    const unauthProvider = {
      ...createMemorySyncProvider(false),
      sourceId: 'webdav:bad',
      displayName: 'Unauth WebDAV',
    };
    const engine = new CloudSyncEngine({
      getSyncProvider: () => null,
      fileStore: createMemoryFileStore(),
      compute: nodeCompute,
    });
    await expect(engine.probeSyncBackend(unauthProvider, 'webdav:bad')).rejects.toMatchObject({
      code: 'AUTH_EXPIRED',
      providerType: 'dropbox',
    });

    const spaceErrProvider: SyncProvider = {
      ...createMemorySyncProvider(true),
      sourceId: 'webdav:err',
      providerType: 'webdav',
      async readSyncFile() {
        throw new CloudStorageError({
          code: 'SERVER_ERROR',
          providerType: 'webdav',
          status: 500,
        });
      },
    };
    await expect(engine.probeSyncBackend(spaceErrProvider, 'webdav:err')).rejects.toMatchObject({
      code: 'SERVER_ERROR',
      providerType: 'webdav',
    });
  });

  it('merges assets-manifest.json with delta uploads/downloads, sha256 skip, deletion tombstones, >10 MB skip, isolated errors, and backend switch migration', async () => {
    // 1. Pure mergeAssetManifests checks (upload, download, unchanged sha256 skip, tombstones, 10MB cap)
    const plan = mergeAssetManifests(
      [
        {
          id: 'font-Upload.woff2',
          kind: 'font',
          name: 'Upload',
          mimeType: 'font/woff2',
          size: 500,
          sha256: 'sha-up',
          updatedAt: 2000,
        },
        {
          id: 'bg-Same.png',
          kind: 'background',
          name: 'Same',
          mimeType: 'image/png',
          size: 400,
          sha256: 'sha-same',
          updatedAt: 1500,
        },
        {
          id: 'font-DeletedLocal.ttf',
          kind: 'font',
          name: 'DeletedLocal',
          mimeType: 'font/ttf',
          size: 0,
          sha256: 'sha-del-l',
          updatedAt: 5000,
          deleted: true,
        },
        {
          id: 'bg-TooBig.png',
          kind: 'background',
          name: 'TooBig',
          mimeType: 'image/png',
          size: 11 * 1024 * 1024,
          sha256: 'sha-big',
          updatedAt: 6000,
        },
      ],
      [
        {
          id: 'bg-Same.png',
          kind: 'background',
          name: 'Same',
          mimeType: 'image/png',
          size: 400,
          sha256: 'sha-same',
          updatedAt: 1500,
        },
        {
          id: 'bg-RemoteNew.webp',
          kind: 'background',
          name: 'RemoteNew',
          mimeType: 'image/webp',
          size: 700,
          sha256: 'sha-dl',
          updatedAt: 3000,
        },
        {
          id: 'font-DeletedLocal.ttf',
          kind: 'font',
          name: 'DeletedLocal',
          mimeType: 'font/ttf',
          size: 300,
          sha256: 'sha-del-l',
          updatedAt: 2000,
        },
      ]
    );
    expect(plan.toUpload.map((e) => e.id)).toEqual(['font-Upload.woff2']);
    expect(plan.toDownload.map((e) => e.id)).toEqual(['bg-RemoteNew.webp']);
    expect(plan.toDeleteRemotely.map((e) => e.id)).toEqual(['font-DeletedLocal.ttf']);
    expect(plan.oversizedLocalIds).toEqual(['bg-TooBig.png']);
    expect(plan.mergedEntries.some((e) => e.id === 'bg-TooBig.png')).toBe(false);

    // 2. Live syncCustomAssetsWithProvider: unchanged sha256 skips binary read/write & >10MB is skipped cleanly
    const baseProvider = createMemorySyncProvider(true);
    const syncFiles = baseProvider.files;
    const writePaths: string[] = [];
    const readPaths: string[] = [];
    const trackingProvider: SyncProvider = {
      ...baseProvider,
      async readSyncFile(p) {
        readPaths.push(p);
        return baseProvider.readSyncFile(p);
      },
      async writeSyncFile(p, d, ct) {
        writePaths.push(p);
        return baseProvider.writeSyncFile(p, d, ct);
      },
    };

    const fontFile = new File([new Uint8Array([1, 2, 3, 4])], 'CustomSerif.woff2', {
      type: 'font/woff2',
    });
    const importedFont = await importCustomFontFile(fontFile);

    // Put an >10MB local background directly (kept locally, excluded from sync)
    await putCustomAsset({
      id: 'bg-Huge.png',
      kind: 'background',
      name: 'Huge',
      fileName: 'Huge.png',
      mimeType: 'image/png',
      blob: new Blob([new Uint8Array(16)]),
      size: 11 * 1024 * 1024,
      sha256: 'huge-sha',
      addedAt: 2_000,
      updatedAt: 2_000,
    });

    // Put a remote background ready for download
    const remoteBgBytes = new Uint8Array([9, 8, 7, 6]);
    const remoteBgSha = await nodeCompute.sha256Hex(remoteBgBytes);
    const remoteManifest: { entries: SyncedAssetManifestEntry[] } = {
      entries: [
        {
          id: 'bg-CloudPaper.webp',
          kind: 'background',
          name: 'CloudPaper',
          mimeType: 'image/webp',
          size: remoteBgBytes.byteLength,
          sha256: remoteBgSha,
          updatedAt: Date.now() + 10_000,
        },
      ],
    };
    syncFiles.set(ASSETS_MANIFEST_PATH, new TextEncoder().encode(JSON.stringify(remoteManifest)));
    syncFiles.set('assets/bg-CloudPaper.webp', remoteBgBytes);

    const firstRes = await syncCustomAssetsWithProvider(trackingProvider, 'merge');
    expect(firstRes.uploaded).toBe(1);
    expect(firstRes.downloaded).toBe(1);
    expect(firstRes.skippedOversizedIds).toEqual(['bg-Huge.png']);
    expect(syncFiles.has(`assets/${importedFont.id}`)).toBe(true);
    expect(syncFiles.has('assets/bg-Huge.png')).toBe(false);
    expect((await getCustomAsset('bg-CloudPaper.webp'))?.name).toBe('CloudPaper');

    // Second sync immediately skips binary upload/download and doesn't rewrite unchanged manifest
    readPaths.length = 0;
    writePaths.length = 0;
    const secondRes = await syncCustomAssetsWithProvider(trackingProvider, 'merge');
    expect(secondRes.uploaded).toBe(0);
    expect(secondRes.downloaded).toBe(0);
    expect(readPaths).toEqual([ASSETS_MANIFEST_PATH]);
    expect(writePaths).toEqual([]);

    // 3. Delete locally -> tombstone propagates and deletes remote assets/<id> cleanly
    await deleteCustomAsset(importedFont.id);
    expect(await getCustomAsset(importedFont.id)).toBeUndefined();
    expect((await getCustomAssetRaw(importedFont.id))?.deleted).toBe(true);
    const delRes = await syncCustomAssetsWithProvider(trackingProvider, 'merge');
    expect(delRes.deletedRemotely).toBe(1);
    expect(syncFiles.has(`assets/${importedFont.id}`)).toBe(false);

    // 4. Single failing asset download preserves progress/settings sync inside CloudSyncEngine
    const book = makeBook({ pathHash: 'asset-err-book', title: 'Resilient Book' });
    await putBookMetadata(book);
    await putBookState({ pathHash: book.pathHash, updatedAt: 4_000, percent: 50 });
    syncFiles.set(
      ASSETS_MANIFEST_PATH,
      new TextEncoder().encode(
        JSON.stringify({
          entries: [
            {
              id: 'font-Broken.woff2',
              kind: 'font',
              name: 'BrokenFont',
              mimeType: 'font/woff2',
              size: 120,
              sha256: 'sha-broken',
              updatedAt: Date.now() + 50_000,
            },
          ],
        })
      )
    );
    // Notice 'assets/font-Broken.woff2' intentionally missing -> fails cleanly without breaking sync
    const engine = new CloudSyncEngine({
      getSyncProvider: () => ({ ...trackingProvider, sourceId: 'webdav:main' }),
      fileStore: createMemoryFileStore(),
      compute: nodeCompute,
      isOnline: () => true,
      now: () => 20_000,
    });
    await engine.markBookStateDirty(book.pathHash);
    const cycleRes = await engine.syncNow({ forcePull: true });
    expect(cycleRes.outcome).toBe('synced');
    expect(cycleRes.syncedBooks).toBe(1);
    expect(cycleRes.assetWarning).toContain('BrokenFont');
    expect(syncFiles.has(PROGRESS_INDEX_PATH)).toBe(true);

    // 5. Switching to a new Sync Backend with 'upload-local' carries active local assets over
    const targetBase = withCreateOnlyHistory();
    const targetFiles = targetBase.files;
    const targetProvider: SyncProvider & { sourceId: string } = {
      ...targetBase,
      sourceId: 'dropbox:new-target',
    };
    const switchRes = await engine.switchSyncBackend(targetProvider, 'upload-local', {
      backendId: 'dropbox:new-target',
    });
    expect(switchRes.outcome).toBe('synced');
    expect(targetFiles.has(ASSETS_MANIFEST_PATH)).toBe(true);
    expect(targetFiles.has('assets/bg-CloudPaper.webp')).toBe(true);
    expect(targetFiles.has('assets/bg-Huge.png')).toBe(false);
    expect((await listCustomAssets('background')).map((b) => b.id)).toContain('bg-CloudPaper.webp');
  });

  it('resolveBookSyncIdentity preserves concurrent isPinned updates and avoids resurrecting deleted books', async () => {
    const fileStore = createMemoryFileStore();
    setPlatformFileStore(fileStore);
    await fileStore.writeBytes('raw_pin_race', new Uint8Array([1, 2, 3, 4]));

    const slowFileStore: LocalFileStore = {
      ...fileStore,
      async getFile(key) {
        if (key === 'raw_pin_race') {
          await new Promise((r) => setTimeout(r, 30));
        }
        return fileStore.getFile(key);
      },
    };

    const book: BookMetadata = {
      pathHash: 'pin-race-book',
      opfsKey: 'raw_pin_race',
      relativePath: 'local/PinRace.fb2',
      fileName: 'PinRace.fb2',
      format: 'fb2',
      title: 'Pin Race',
      authors: ['Author'],
      genres: [],
      chapterCount: 1,
      totalChars: 100,
      fileSize: 4,
      parserVersion: 1,
      isPinned: false,
      lastOpenedAt: 8000,
      addedAt: 1000,
      toc: [],
    };
    await putBookMetadata(book);
    await putBookState({ pathHash: book.pathHash, updatedAt: 8000, percent: 25 });

    const provider = createMemorySyncProvider();
    const engine = new CloudSyncEngine({
      getSyncProvider: () => provider,
      fileStore: slowFileStore,
      compute: nodeCompute,
      now: () => 20_000,
    });

    // Start background sync while OPFS fingerprint hashing is slow, then pin concurrently
    const syncPromise = engine.syncNow({ forcePull: true });
    const cacheMgr = new CacheManager(fileStore);
    await new Promise((r) => setTimeout(r, 5));
    await cacheMgr.setPinned(book.pathHash, true);

    const res = await syncPromise;
    expect(res.outcome).toBe('synced');
    const finalMeta = await getBookMetadata(book.pathHash);
    expect(finalMeta?.isPinned).toBe(true);
    expect(finalMeta?.syncBookId).toBeTruthy();

    // Concurrent deletion while resolveBookSyncIdentity is hashing does not resurrect deleted metadata
    await putBookMetadata({
      ...book,
      pathHash: 'delete-race-book',
      syncBookId: undefined,
      contentHash: undefined,
    });
    const staleBook = (await getBookMetadata('delete-race-book'))!;
    const resolvePromise = engine.resolveBookSyncIdentity(staleBook, []);
    await deleteBookContentData('delete-race-book');
    await resolvePromise;
    expect(await getBookMetadata('delete-race-book')).toBeUndefined();
  });

  it('resolveBookSyncIdentity adopts the newest same-hash entry over a pathHash-derived bookId', async () => {
    const fileStore = createMemoryFileStore();
    setPlatformFileStore(fileStore);
    const contentHash = 'b'.repeat(64);
    const meta = makeBook({
      pathHash: 'dup-hash-book',
      contentHash,
      syncBookId: 'bk_pathhashderived',
      sourceId: 'onedrive:personal',
      sourceUri: 'acct@onedrive:/Books/Dune.epub',
      providerHash: undefined,
    });
    await putBookMetadata(meta);
    const engine = new CloudSyncEngine({
      getSyncProvider: () => createMemorySyncProvider(),
      fileStore,
      compute: nodeCompute,
    });
    const entry = (bookId: string, t: number) => ({
      bookId,
      contentHash,
      pathSuffix: 'books/dune.epub',
      fileName: 'Dune.epub',
      p: 40,
      t,
    });
    const res = await engine.resolveBookSyncIdentity(meta, [
      entry('bk_pathhashderived', 8000),
      entry('bk_winner', 9000),
    ]);
    expect(res.bookId).toBe('bk_winner');
    expect((await getBookMetadata('dup-hash-book'))?.syncBookId).toBe('bk_winner');
  });
});
