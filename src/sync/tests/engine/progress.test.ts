import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { gzipSync } from 'node:zlib';
import { createMemoryFileStore } from '@/platform/tests/memoryFileStore';
import { nodeCompute } from '@/platform/tests/nodePlatform';
import {
  CloudStorageError,
  getBookState,
  getPersistedProgressIndex,
  listSyncQueue,
  putBookMetadata,
  putBookState,
  putPersistedProgressIndex,
} from '@/storage';
import { findProgressTextEncoding, type ProgressIndexEntry } from '../../bookIdentity';
import { upsertLocalProgressIndexForBook } from '../../localHistory';
import { ASSETS_MANIFEST_PATH } from '../../assetSync';
import { CloudSyncEngine, PROGRESS_INDEX_PATH, SYNC_SETTINGS_PATH } from '../../syncEngine';

import { resetSyncEngineTestData, createMemorySyncProvider, makeBook } from './fixtures';

describe('Sync progress and scheduling', () => {
  beforeEach(resetSyncEngineTestData);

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

  it('polls only for visible online readers and prioritizes queued work', async () => {
    const provider = createMemorySyncProvider();
    let activeProvider: typeof provider | null = provider;
    let online = true;
    const interval = 60_000;
    const updated = vi.fn();
    const compress = vi.fn(nodeCompute.gzipCompress);
    const engine = new CloudSyncEngine({
      getSyncProvider: () => activeProvider,
      isOnline: () => online,
      compute: { ...nodeCompute, gzipCompress: compress },
      fileStore: createMemoryFileStore(),
      syncIntervalMs: interval,
      onSyncUpdated: updated,
    });
    const book = makeBook({ syncBookId: 'book', contentHash: 'edition' });
    await putBookMetadata(book);
    await putBookState({ pathHash: book.pathHash, updatedAt: 100, percent: 10 });
    expect((await engine.syncNow({ forcePull: true })).outcome).toBe('synced');
    updated.mockClear();
    compress.mockClear();
    const put = vi.spyOn(IDBObjectStore.prototype, 'put');
    const read = vi.spyOn(provider, 'readSyncFile');
    const auth = vi.spyOn(provider, 'isAuthenticated');
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const timer = vi.spyOn(globalThis, 'setTimeout');
    const stop = engine.startLifecycleListeners();
    const tick = async () => {
      const schedules = () => timer.mock.calls.filter(([, delay]) => delay === interval).length;
      const previous = schedules();
      await vi.advanceTimersByTimeAsync(interval);
      await vi.waitFor(() => expect(schedules()).toBeGreaterThan(previous));
    };
    try {
      await tick();
      const unwatch = engine.watchReaderProgress();
      visibility.mockReturnValue('hidden');
      await tick();
      visibility.mockReturnValue('visible');
      online = false;
      await tick();
      online = true;
      activeProvider = null;
      await tick();
      expect(auth).not.toHaveBeenCalled();
      expect(read).not.toHaveBeenCalled();

      activeProvider = provider;
      await tick();
      await tick();
      expect(read.mock.calls).toEqual([[PROGRESS_INDEX_PATH], [PROGRESS_INDEX_PATH]]);
      expect(updated).not.toHaveBeenCalled();
      expect(compress).not.toHaveBeenCalled();
      expect(put).not.toHaveBeenCalled();
      expect(await listSyncQueue()).toEqual([]);

      read.mockImplementationOnce(async (path) => {
        await engine.markSettingsDirty();
        return provider.files.get(path) ?? null;
      });
      await tick();
      expect(await listSyncQueue()).toMatchObject([{ type: 'settings' }]);

      read.mockClear();
      await tick();
      expect(engine.getStatus()).toMatchObject({ lastOutcome: 'synced', pendingCount: 0 });
      expect(read).toHaveBeenCalledWith(SYNC_SETTINGS_PATH);
      expect(read).toHaveBeenCalledWith(ASSETS_MANIFEST_PATH);
      expect(await listSyncQueue()).toEqual([]);

      unwatch();
      read.mockClear();
      await tick();
      expect(read).not.toHaveBeenCalled();
    } finally {
      stop();
      timer.mockRestore();
      vi.useRealTimers();
      visibility.mockRestore();
      put.mockRestore();
    }
  });

  it('runs a full manual sync after an active reader poll', async () => {
    const provider = createMemorySyncProvider();
    const interval = 60_000;
    const engine = new CloudSyncEngine({
      getSyncProvider: () => provider,
      compute: nodeCompute,
      syncIntervalMs: interval,
    });
    let releasePoll!: () => void;
    const heldPoll = new Promise<void>((resolve) => {
      releasePoll = resolve;
    });
    const read = vi.spyOn(provider, 'readSyncFile').mockImplementationOnce(async () => {
      await heldPoll;
      return null;
    });
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const unwatch = engine.watchReaderProgress();
    const stop = engine.startLifecycleListeners();
    try {
      await vi.advanceTimersByTimeAsync(interval);
      await vi.waitFor(() => expect(read.mock.calls).toEqual([[PROGRESS_INDEX_PATH]]));
      await engine.markSettingsDirty();
      const manual = engine.syncNow({ forcePull: true, fullPush: true });
      releasePoll();
      expect((await manual).outcome).toBe('synced');
      expect(read).toHaveBeenCalledWith(SYNC_SETTINGS_PATH);
      expect(read).toHaveBeenCalledWith(ASSETS_MANIFEST_PATH);
      expect(await listSyncQueue()).toEqual([]);
    } finally {
      releasePoll();
      unwatch();
      stop();
      vi.useRealTimers();
      visibility.mockRestore();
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
});
