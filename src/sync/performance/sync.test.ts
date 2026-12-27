import 'fake-indexeddb/auto';
import { createHash } from 'node:crypto';
import { gunzipSync, gzipSync } from 'node:zlib';
import { expect, it, vi } from 'vitest';
import {
  IndexedDBFallbackFileStore,
  clearFolioDBDataForTests,
  listSyncQueue,
  putBookMetadata,
  putBookState,
} from '@/storage';
import type { SyncProvider } from '@/storage/providers';
import { CloudSyncEngine, DEFAULT_SYNC_INTERVAL_MS, PROGRESS_INDEX_PATH } from '@/sync/syncEngine';
import sampleSizes from '../../../scripts/performance/sampleSizes.json';
import {
  reportEnabled,
  reportWorkload,
  startTiming,
  timingOnly,
  workloadSamples,
} from '../../utils/testTiming';

const { nodeQuickRepeats, nodeSyncChapterUpdates, nodeSyncIdleChecks } = sampleSizes;
const repeats = timingOnly ? [0] : workloadSamples(nodeQuickRepeats);

function fakeCloud() {
  const files = new Map<string, Uint8Array>();
  const state = { reachable: true };
  const readSyncFile = vi.fn(async (path: string) => {
    if (!state.reachable) throw new TypeError('Failed to fetch');
    return files.get(path) ?? null;
  });
  const writeSyncFile = vi.fn(async (path: string, data: Uint8Array) => {
    if (!state.reachable) throw new TypeError('Failed to fetch');
    files.set(path, data);
  });
  const provider = {
    providerType: 'dropbox',
    displayName: 'Synthetic DropBox',
    isAuthenticated: vi.fn(async () => true),
    async authenticate() {},
    async logout() {},
    readSyncFile,
    writeSyncFile,
    async deleteSyncFile(path: string) {
      files.delete(path);
    },
  } satisfies SyncProvider;
  return { provider, state };
}

function observeQueueOperations() {
  const operations = { reads: 0, counts: 0 };
  const { getAll, count } = IDBObjectStore.prototype;
  vi.spyOn(IDBObjectStore.prototype, 'getAll').mockImplementation(function (
    this: IDBObjectStore,
    ...args
  ) {
    if (this.name === 'syncQueue') operations.reads++;
    return getAll.apply(this, args);
  });
  vi.spyOn(IDBObjectStore.prototype, 'count').mockImplementation(function (
    this: IDBObjectStore,
    ...args
  ) {
    if (this.name === 'syncQueue') operations.counts++;
    return count.apply(this, args);
  });
  return operations;
}

async function seedHistory() {
  for (let index = 0; index < 24; index++) {
    const pathHash = `synthetic-sync-${index}`;
    const fileName = `${pathHash}.fb2`;
    await putBookMetadata({
      pathHash,
      fileName,
      relativePath: fileName,
      title: `Synthetic volume ${index + 1}`,
      authors: [],
      genres: [],
      format: 'fb2',
      isPinned: false,
      addedAt: 1,
      lastOpenedAt: index + 2,
      chapterCount: 32,
      totalChars: 819_200,
      fileSize: 870_000,
      toc: [],
    });
    await putBookState({ pathHash, updatedAt: index + 2, percent: index });
  }
}

function observeCycles() {
  const { provider, state } = fakeCloud();
  const connection = { online: true, activeProvider: provider as SyncProvider | null };
  const isOnline = vi.fn(() => connection.online);
  const compress = vi.fn(async (data: Uint8Array) => new Uint8Array(gzipSync(data)));
  const engine = new CloudSyncEngine({
    getSyncProvider: () => connection.activeProvider,
    isOnline,
    fileStore: new IndexedDBFallbackFileStore(),
    compute: {
      async sha256Hex(input) {
        return createHash('sha256').update(input).digest('hex');
      },
      gzipCompress: compress,
      async gzipDecompress(data) {
        return new Uint8Array(gunzipSync(data));
      },
    },
  });
  return { engine, provider, state, connection, compress, isOnline };
}

async function timeSyncBatch(
  engine: CloudSyncEngine,
  flushCount: () => number,
  readingBurst: (chapters: number, advanceClock: (ms: number) => unknown) => Promise<void>,
  editedProgress: () => number | undefined
) {
  // Short phases can read as zero CPU on Windows. Batch the actual sync operations.
  expect(await listSyncQueue()).toHaveLength(0);
  const beforeIdle = flushCount();
  const idleElapsed = startTiming(1);
  for (let check = 0; check < nodeSyncIdleChecks; check++) await engine.flushIfDirty();
  const idle = idleElapsed();
  expect(flushCount() - beforeIdle).toBe(nodeSyncIdleChecks);
  const burstElapsed = startTiming(1);
  await readingBurst(nodeSyncChapterUpdates, (ms) => vi.setSystemTime(Date.now() + ms));
  const burst = burstElapsed();
  await engine.flushIfDirty();
  expect(editedProgress()).toBe(((nodeSyncChapterUpdates - 1) % 100) + 1);
  expect(await listSyncQueue()).toHaveLength(0);
  return {
    idleChecks: nodeSyncIdleChecks,
    chapterUpdates: nodeSyncChapterUpdates,
    timings: { idle, burst },
  };
}

async function exerciseSync(sample: number) {
  if (reportEnabled && !timingOnly) await clearFolioDBDataForTests();
  await seedHistory();
  const { engine, provider, state, connection, compress, isOnline } = observeCycles();
  const warmup = await engine.syncNow({ forcePull: true });
  expect(warmup.outcome).toBe('synced');
  expect(engine.getCachedProgressIndex()).toHaveLength(24);
  const historyWrites = () =>
    provider.writeSyncFile.mock.calls.filter(([path]) => path === PROGRESS_INDEX_PATH).length;
  const requests = () =>
    provider.readSyncFile.mock.calls.length + provider.writeSyncFile.mock.calls.length;
  const clearMetrics = () => {
    provider.readSyncFile.mockClear();
    provider.writeSyncFile.mockClear();
    provider.isAuthenticated.mockClear();
    compress.mockClear();
  };
  clearMetrics();
  const queue = observeQueueOperations();
  const pathHash = 'synthetic-sync-0';
  const editedProgress = () =>
    engine.getCachedProgressIndex().find(({ fileName }) => fileName === `${pathHash}.fb2`)?.p;
  const edit = async (percent: number) => {
    await putBookState({ pathHash, updatedAt: Date.now(), percent });
    await engine.markBookStateDirty(pathHash);
  };
  const readingBurst = async (chapters: number, advanceClock: (ms: number) => unknown) => {
    for (let chapter = 0; chapter < chapters; chapter++) {
      await edit((chapter % 100) + 1);
      await engine.flushIfDirtyThrottled();
      await advanceClock(2_000);
    }
  };
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  const flush = vi.spyOn(engine, 'flushIfDirty');
  const stop = engine.startLifecycleListeners();
  const advanceMinute = async () => {
    await vi.advanceTimersByTimeAsync(DEFAULT_SYNC_INTERVAL_MS);
    await flush.mock.results.at(-1)?.value;
  };
  const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  try {
    expect(DEFAULT_SYNC_INTERVAL_MS).toBe(60_000);
    const idleElapsed = startTiming(sample);
    for (let minute = 0; minute < 5; minute++) await advanceMinute();
    const idleTiming = idleElapsed();
    expect(flush).toHaveBeenCalledTimes(5);
    if (!timingOnly) expect(queue).toEqual({ reads: 0, counts: 5 });
    expect(provider.isAuthenticated).toHaveBeenCalledTimes(0);
    expect(requests()).toBe(0);
    expect(compress).toHaveBeenCalledTimes(0);
    const idle = {
      wakeups: flush.mock.calls.length,
      queueCounts: queue.counts,
      requests: requests(),
    };

    await vi.advanceTimersByTimeAsync(30_001);
    const burstElapsed = startTiming(sample);
    await readingBurst(12, vi.advanceTimersByTimeAsync);
    const burstTiming = burstElapsed();
    expect(historyWrites()).toBe(1);
    expect(compress.mock.calls.length).toBeLessThanOrEqual(2);
    expect(requests()).toBeLessThanOrEqual(7);
    // One queue scan per coalescing write plus the work in the completed cycle.
    if (!timingOnly) expect(queue.reads).toBeLessThanOrEqual(16);
    const burst = {
      requests: requests(),
      historyWrites: historyWrites(),
      queueReads: queue.reads,
    };
    expect(await listSyncQueue()).toHaveLength(1);

    visibility.mockReturnValue('hidden');
    document.dispatchEvent(new Event('visibilitychange'));
    await flush.mock.results.at(-1)?.value;
    expect(historyWrites()).toBe(2);
    expect(editedProgress()).toBe(12);
    expect(await listSyncQueue()).toHaveLength(0);

    await edit(50);
    clearMetrics();
    state.reachable = false;
    await advanceMinute();
    expect(requests()).toBe(1);
    expect(historyWrites()).toBe(0);
    expect(engine.getStatus().lastOutcome).toBe('offline');
    expect(await listSyncQueue()).toHaveLength(1);

    const beforeUnavailable = { ...queue };
    const attempts = flush.mock.calls.length;
    isOnline.mockClear();
    connection.online = false;
    for (let minute = 0; minute < 3; minute++) await advanceMinute();
    connection.online = true;
    connection.activeProvider = null;
    for (let minute = 0; minute < 2; minute++) await advanceMinute();
    if (!timingOnly) {
      expect(queue).toEqual(beforeUnavailable);
      expect(flush).toHaveBeenCalledTimes(attempts);
      expect(isOnline).toHaveBeenCalledTimes(5);
    }
    expect(requests()).toBe(1);
    const unavailable = {
      wakeups: isOnline.mock.calls.length,
      queueReads: queue.reads - beforeUnavailable.reads,
      queueCounts: queue.counts - beforeUnavailable.counts,
    };

    connection.activeProvider = provider;
    state.reachable = true;
    window.dispatchEvent(new Event('online'));
    await flush.mock.results.at(-1)?.value;
    expect(historyWrites()).toBe(1);
    expect(requests()).toBeLessThanOrEqual(8);
    expect(editedProgress()).toBe(50);
    expect(await listSyncQueue()).toHaveLength(0);
    expect(compress.mock.calls.length).toBeLessThanOrEqual(2);

    await edit(60);
    window.dispatchEvent(new Event('pagehide'));
    await flush.mock.results.at(-1)?.value;
    expect(historyWrites()).toBe(2);
    expect(editedProgress()).toBe(60);
    expect(await listSyncQueue()).toHaveLength(0);

    stop();
    const completedAttempts = flush.mock.calls.length;
    window.dispatchEvent(new Event('online'));
    window.dispatchEvent(new Event('pagehide'));
    await advanceMinute();
    expect(flush).toHaveBeenCalledTimes(completedAttempts);
    const counters = {
      idle,
      burst,
      unavailable,
      requestsSinceFailure: requests(),
      historyWritesSinceFailure: historyWrites(),
    };
    // The full scenario above warms queue checks and reading updates in this process.
    reportWorkload('sync', sample, {
      ...counters,
      timings: { idle: idleTiming, burst: burstTiming },
    });
    if (timingOnly) {
      const batch = await timeSyncBatch(
        engine,
        () => flush.mock.calls.length,
        readingBurst,
        editedProgress
      );
      reportWorkload('sync', 1, batch);
    }
  } finally {
    stop();
    vi.useRealTimers();
    vi.restoreAllMocks();
  }
}

it.for(repeats)(
  'bounds sync work while idle, reading, hidden, and recovering from a network failure %#',
  exerciseSync
);
