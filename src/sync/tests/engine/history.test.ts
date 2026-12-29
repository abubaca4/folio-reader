import 'fake-indexeddb/auto';
import { dropboxDownloadArg } from '@/storage/tests/dropboxRequests';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { setPlatformFileStore } from '@/platform';
import type { LocalFileStore } from '@/platform/types';
import { createMemoryFileStore } from '@/platform/tests/memoryFileStore';
import { nodeCompute } from '@/platform/tests/nodePlatform';
import { createMemoryKV } from '@/storage/tests/memoryKeyValue';
import {
  clearFolioDBDataForTests,
  CacheManager,
  clearSyncQueue,
  deleteBookContentData,
  deleteBookState,
  getBookMetadata,
  getBookState,
  getCachedDirectoryListing,
  getCoverThumbnail,
  getPersistedTombstones,
  listBooks,
  listCachedDirectoriesForAccount,
  loadSyncedSettings,
  putBookMetadata,
  putCoverThumbnail,
  putBookState,
  putCachedDirectoryListing,
  evictDirectoryCachePrefix,
  purgeAccountDirectoryCache,
  resetAllSettingsToDefaults,
  resetFolioDBForTests,
  saveSyncedSettings,
} from '@/storage';
import type { BookSourceProvider, SyncProvider } from '@/storage/providers';
import type { BookMetadata } from '@/types/book';
import { type ProgressIndexEntry } from '../../bookIdentity';
import {
  CloudSyncEngine,
  type DeletionTombstones,
  PROGRESS_INDEX_PATH,
  type RemoteProgressIndexFile,
  type RemoteSettingsFile,
  SYNC_SETTINGS_PATH,
} from '../../syncEngine';
import { openOrCacheCloudBook } from '../../cloudBookLoader';

import { resetSyncEngineTestData, createMemorySyncProvider, makeBook } from './fixtures';

describe('History storage and cleanup', () => {
  beforeEach(resetSyncEngineTestData);

  it('loads remote history through the engine override when no local cache exists', async () => {
    const provider = createMemorySyncProvider();
    const entry: ProgressIndexEntry = {
      bookId: 'bk_remote_override',
      contentHash: 'remote-hash',
      pathSuffix: 'books/remote.epub',
      fileName: 'remote.epub',
      p: 30,
      t: 10,
    };
    const loadRemote = vi.fn(async (_provider: SyncProvider) => ({
      entries: [entry],
      tombstones: {},
    }));
    class EngineWithRemoteHistory extends CloudSyncEngine {
      override readRemoteProgressIndexBundle = loadRemote;
    }
    const engine = new EngineWithRemoteHistory({
      getSyncProvider: () => provider,
      fileStore: createMemoryFileStore(),
      compute: nodeCompute,
      isOnline: () => true,
    });

    await expect(engine.getCachedOrLoadProgressIndex()).resolves.toEqual([
      expect.objectContaining({ bookId: entry.bookId, p: entry.p }),
    ]);
    expect(loadRemote).toHaveBeenCalledExactlyOnceWith(provider);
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
      const download = dropboxDownloadArg(url, headers);
      if (download) {
        const val = remoteFiles.get(download.path);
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
