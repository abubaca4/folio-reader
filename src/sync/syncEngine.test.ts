import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { gzipSync, gunzipSync } from 'node:zlib';
import type { HeavyComputeAdapter, LocalFileStore } from '@/platform/types';
import {
  clearSyncQueue,
  ConnectionStore,
  getBookMetadata,
  getBookState,
  listSyncQueue,
  loadDeviceSettings,
  loadSyncedSettings,
  putBookMetadata,
  putBookState,
  resetFolioDBForTests,
  resetSettingsMemoryFallbackForTests,
  saveDeviceSettings,
  saveSyncedSettings,
} from '@/storage';
import type { CloudFileEntry, DropboxKeyValueStorage } from '@/storage';
import type { BookSourceProvider, SyncProvider } from '@/storage/providers';
import type { BookMetadata } from '@/types/book';
import type { ProgressIndexEntry } from './bookIdentity';
import {
  CloudSyncEngine,
  getBookStateSyncPath,
  getCatalogSyncPath,
  MAX_RECENT_BOOKS,
  PROGRESS_INDEX_PATH,
  RECENT_BOOKS_PATH,
  type RemoteBookStateFile,
  type RemoteRecentFile,
  type RemoteSettingsFile,
  type SourceCatalogFile,
  SYNC_SETTINGS_PATH,
} from './syncEngine';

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
  it('registers multiple sources, handles startup OAuth callback, and cleans URL preserving hash', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () =>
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

    const authReq = await store.createPendingDropboxAuth({
      sourceId: 'dropbox:personal',
      displayName: 'Personal Dropbox',
      appKey: 'key-personal',
      redirectUri: 'https://user.github.io/folio-reader/',
    });
    expect(store.getBookSourceProviders()).toHaveLength(2);

    const replacedUrls: string[] = [];
    const callbackUrl = `https://user.github.io/folio-reader/?code=pkce_code_99&state=${encodeURIComponent(
      authReq.state
    )}#/settings`;
    const result = await store.completeOAuthRedirectCallback(callbackUrl, (next) => {
      replacedUrls.push(next);
    });

    expect(result).toEqual({ handled: true, sourceId: 'dropbox:personal' });
    expect(replacedUrls).toEqual(['/folio-reader/#/settings']);
    expect(store.getActiveSyncSourceId()).toBe('dropbox:personal');
    expect(await store.getBookSourceProvider('dropbox:personal')?.isAuthenticated()).toBe(true);
    expect(store.getActiveSyncProvider()?.providerType).toBe('dropbox');

    // Non-OAuth startup URL returns handled: false without modifying URL.
    expect(
      await store.completeOAuthRedirectCallback('https://user.github.io/folio-reader/#/library')
    ).toEqual({ handled: false });
  });
});

describe('CloudSyncEngine', () => {
  beforeEach(async () => {
    resetFolioDBForTests();
    resetSettingsMemoryFallbackForTests();
    await clearSyncQueue();
  });

  it('queues offline dirty state safely in IndexedDB and flushes gzipped index, recent.json, and states/<bookId>.json when online', async () => {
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
      bookmarks: [{ id: 'bm1', label: 'Mid', createdAt: 1999, anchor: { chapterId: 'ch2', chapterIndex: 1, blockIndex: 4, charOffset: 12, contextBefore: 'b', contextAfter: 'a', globalPercent: 42.5, updatedAt: 2000 } }],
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

    // Verify gzipped progress-index.json.gz roundtrip
    const rawIdx = syncProvider.files.get(PROGRESS_INDEX_PATH)!;
    const decodedIdx = JSON.parse(
      new TextDecoder().decode(await nodeCompute.gzipDecompress(rawIdx))
    ) as ProgressIndexEntry[];
    expect(decodedIdx).toHaveLength(1);
    expect(decodedIdx[0]!.sourceUri).toBe('alex@dropbox:/BOOKS/Dune.epub');
    expect(decodedIdx[0]!.providerHashes).toEqual({ dropbox: 'dbx-provider-hash-1' });
    expect(decodedIdx[0]!.p).toBe(42.5);

    const bookId = decodedIdx[0]!.bookId;
    const stateJson = JSON.parse(
      new TextDecoder().decode(syncProvider.files.get(getBookStateSyncPath(bookId))!)
    ) as RemoteBookStateFile;
    expect(stateJson.percent).toBe(42.5);
    expect(stateJson.anchor?.chapterId).toBe('ch2');
    expect(stateJson.bookmarks).toHaveLength(1);

    // Verify recent.json includes sourceUri
    const recentJson = JSON.parse(
      new TextDecoder().decode(syncProvider.files.get(RECENT_BOOKS_PATH)!)
    ) as RemoteRecentFile;
    expect(recentJson.items).toHaveLength(1);
    expect(recentJson.items[0]!.sourceUri).toBe('alex@dropbox:/BOOKS/Dune.epub');
  });

  it('caps recent.json at 100 entries ordered newest first', async () => {
    const syncProvider = createMemorySyncProvider(true);
    const existingRecent: RemoteRecentFile = {
      updatedAt: 1000,
      items: Array.from({ length: 105 }, (_, i) => ({
        bookId: `bk_${i}`,
        fileName: `book_${i}.epub`,
        title: `Book ${i}`,
        percent: i,
        lastOpenedAt: 100 + i,
      })),
    };
    await syncProvider.writeSyncFile(
      RECENT_BOOKS_PATH,
      new TextEncoder().encode(JSON.stringify(existingRecent))
    );

    const engine = new CloudSyncEngine({
      getSyncProvider: () => syncProvider,
      fileStore: createMemoryFileStore(),
      compute: nodeCompute,
      now: () => 9999,
    });

    const readBack = await engine.readRemoteRecent(syncProvider);
    await engine.writeRemoteRecent(syncProvider, readBack);
    const saved = await engine.readRemoteRecent(syncProvider);
    expect(saved).toHaveLength(MAX_RECENT_BOOKS);
    expect(saved[0]!.bookId).toBe('bk_104');
    expect(saved[MAX_RECENT_BOOKS - 1]!.bookId).toBe('bk_5');
  });

  it('handles 3-way conflict detection on dirty push without overwriting remote state', async () => {
    const syncProvider = createMemorySyncProvider(true);
    const fileStore = createMemoryFileStore();
    await fileStore.writeBytes('raw_book_1', new Uint8Array([1, 2, 3]));
    const book = makeBook({ syncBookId: 'bk_conflict_1' });
    await putBookMetadata(book);

    const remoteState: RemoteBookStateFile = {
      bookId: 'bk_conflict_1',
      updatedAt: 5000,
      percent: 78,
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
      getBookStateSyncPath('bk_conflict_1'),
      new TextEncoder().encode(JSON.stringify(remoteState))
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
    expect(res.conflicts).toBe(1);
    expect(conflicts).toEqual([{ bookId: 'bk_conflict_1', localPct: 62, remotePct: 78 }]);

    // Remote state must remain untouched at 78% and queue item remains pending.
    const stillRemote = await engine.readRemoteBookState(syncProvider, 'bk_conflict_1');
    expect(stillRemote?.percent).toBe(78);
    expect((await listSyncQueue()).length).toBe(1);
  });

  it('syncs SyncedReaderSettings in settings.json while NEVER leaking or overwriting DeviceLocalSettings', async () => {
    const syncProvider = createMemorySyncProvider(true);
    saveDeviceSettings({
      ...loadDeviceSettings(),
      desktopMaxWidthMode: 'custom',
      desktopMaxWidthPx: 940,
      cacheLimitPreset: '2gb',
      extendedReadingArea: true,
    });
    const baseSynced = loadSyncedSettings();
    saveSyncedSettings({
      ...baseSynced,
      fontSize: 22,
      themeMode: 'dark',
      typography: {
        ...baseSynced.typography,
        body: {
          ...baseSynced.typography.body,
          sizePx: 22,
        },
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
    ) as RemoteSettingsFile & { settings: Record<string, unknown> };
    expect(uploaded.settings.fontSize).toBe(22);
    expect(uploaded.settings.desktopMaxWidthPx).toBeUndefined();
    expect(uploaded.settings.cacheLimitPreset).toBeUndefined();
    expect(uploaded.settings.extendedReadingArea).toBeUndefined();

    // Simulate remote update with newer timestamp + rogue device-local fields
    const rogueRemote = {
      updatedAt: uploaded.updatedAt + 10_000,
      settings: {
        ...uploaded.settings,
        fontSize: 26,
        typography: {
          ...baseSynced.typography,
          body: {
            ...baseSynced.typography.body,
            sizePx: 26,
          },
        },
        desktopMaxWidthPx: 600,
        extendedReadingArea: false,
      },
    };
    await syncProvider.writeSyncFile(
      SYNC_SETTINGS_PATH,
      new TextEncoder().encode(JSON.stringify(rogueRemote))
    );

    await engine.syncNow({ forcePull: true });
    expect(loadSyncedSettings().fontSize).toBe(26);
    expect(loadDeviceSettings().desktopMaxWidthPx).toBe(940);
    expect(loadDeviceSettings().cacheLimitPreset).toBe('2gb');
    expect(loadDeviceSettings().extendedReadingArea).toBe(true);
  });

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
      getBookSourceProvider: () => sourceProvider,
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

  it('builds manual per-source catalog-<sourceId>.json.gz across nested folders filtering supported formats', async () => {
    const syncProvider = createMemorySyncProvider(true);
    const sourceProvider: BookSourceProvider = {
      sourceId: 'dropbox:main',
      providerType: 'dropbox',
      displayName: 'Main Dropbox',
      async isAuthenticated() {
        return true;
      },
      async authenticate() {},
      async logout() {},
      async getFileMeta() {
        return null;
      },
      async downloadFileStream() {
        throw new Error('not needed');
      },
      async listDirectory(relativePath) {
        if (relativePath === '') {
          return [
            { id: 'f1', name: 'SciFi', relativePath: 'SciFi', isFolder: true, size: 0, mtime: 0 },
            { id: 'b1', name: 'cover.jpg', relativePath: 'cover.jpg', isFolder: false, size: 100, mtime: 10 },
            { id: 'b2', name: 'Story.fb2.zip', relativePath: 'Story.fb2.zip', isFolder: false, size: 500, mtime: 20, providerHash: 'ph-2' },
          ];
        }
        if (relativePath === 'SciFi') {
          return [
            { id: 'b3', name: 'Dune.epub', relativePath: 'SciFi/Dune.epub', isFolder: false, size: 900, mtime: 30, providerHash: 'ph-3' },
            { id: 'b4', name: 'Notes.txt', relativePath: 'SciFi/Notes.txt', isFolder: false, size: 50, mtime: 40 },
          ];
        }
        return [];
      },
    };

    const engine = new CloudSyncEngine({
      getSyncProvider: () => syncProvider,
      fileStore: createMemoryFileStore(),
      compute: nodeCompute,
      now: () => 77_000,
    });

    const catalog = await engine.refreshSourceCatalog(sourceProvider);
    expect(catalog.sourceId).toBe('dropbox:main');
    expect(catalog.entries.map((e) => e.relativePath)).toEqual(['SciFi/Dune.epub', 'Story.fb2.zip']);

    const storedGz = syncProvider.files.get(getCatalogSyncPath('dropbox:main'))!;
    expect(storedGz).toBeDefined();
    const decoded = JSON.parse(
      new TextDecoder().decode(await nodeCompute.gzipDecompress(storedGz))
    ) as SourceCatalogFile;
    expect(decoded.entries).toHaveLength(2);
    expect(decoded.entries[0]!.providerHash).toBe('ph-3');
  });

  it('writes states/<bookId>.json, progress-index.json.gz, recent.json, and settings.json via real DropboxProvider SyncProvider', async () => {
    const uploadedPaths: Array<{ path: string; contentType: string | null }> = [];
    const remoteFiles = new Map<string, Uint8Array>();

    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      if (url === 'https://content.dropboxapi.com/2/files/download') {
        const arg = JSON.parse(headers.get('Dropbox-API-Arg') ?? '{}') as { path: string };
        const val = remoteFiles.get(arg.path);
        if (!val) {
          return new Response(JSON.stringify({ error_summary: 'path/not_found/.' }), { status: 409 });
        }
        return new Response(new Uint8Array(val), { status: 200 });
      }
      if (url === 'https://content.dropboxapi.com/2/files/upload') {
        const arg = JSON.parse(headers.get('Dropbox-API-Arg') ?? '{}') as {
          path: string;
          mode: string;
        };
        expect(arg.mode).toBe('overwrite');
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
      '/.cloudreader/states/bk_dbx_sync_1.json',
      '/.cloudreader/progress-index.json.gz',
      '/.cloudreader/recent.json',
      '/.cloudreader/settings.json',
    ]);
    expect(uploadedPaths.every((u) => u.contentType === 'application/octet-stream')).toBe(true);
  });
});
