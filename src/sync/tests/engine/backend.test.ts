import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it } from 'vitest';
import { gzipSync } from 'node:zlib';
import { createMemoryFileStore } from '@/platform/tests/memoryFileStore';
import { nodeCompute } from '@/platform/tests/nodePlatform';
import { createMemoryKV } from '@/storage/tests/memoryKeyValue';
import {
  CloudStorageError,
  ConnectionStore,
  getBookMetadata,
  getPersistedProgressIndex,
  getSyncBackendBaseline,
  loadSyncedSettings,
  putBookMetadata,
  putBookState,
  putPersistedProgressIndex,
  putSyncBackendBaseline,
  saveSyncedSettings,
} from '@/storage';
import type { SyncProvider } from '@/storage/providers';
import { type ProgressIndexEntry } from '../../bookIdentity';
import {
  CloudSyncEngine,
  PROGRESS_INDEX_PATH,
  type RemoteSettingsFile,
  SYNC_SETTINGS_PATH,
} from '../../syncEngine';

import {
  resetSyncEngineTestData,
  createMemorySyncProvider,
  withCreateOnlyHistory,
  makeBook,
} from './fixtures';

describe('Sync backend switching', () => {
  beforeEach(resetSyncEngineTestData);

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

  async function populatedBackendFixture() {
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

    return { providerB, engine, initialLocal, newRemoteEntries, curRemoteBase, probeB, cachedBook };
  }

  it('switches to cloud history and settings, then merges or overwrites the backend', async () => {
    const { providerB, engine, initialLocal, newRemoteEntries, curRemoteBase, probeB, cachedBook } =
      await populatedBackendFixture();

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
});
