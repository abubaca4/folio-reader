import { type AssetSyncResult, syncCustomAssetsWithProvider } from '../assetSync';
import { mergeProgressMetadata, type ProgressIndexEntry } from '../bookIdentity';
import type { BookMetadata, BookStateRecord, SyncQueueItem } from '@/types/book';
import {
  deleteSyncQueueItems,
  getFolioDB,
  getPersistedProgressIndex,
  getPersistedTombstones,
  listBooks,
  listBookStates,
  listSyncQueue,
  putSyncBackendBaseline,
  writePersistedLastSyncAt,
  type SyncBackendBaseline,
} from '@/storage/db';
import type { SyncProvider } from '@/storage/providers';
import { getSyncedSettingsUpdatedAt } from '@/storage/settingsStore';
import { isSameCachedEdition } from '@/storage/replacement/commit';
import {
  buildLocalProgressIndexEntry,
  sortProgressIndexEntries,
  type HistorySnapshot,
} from '../localHistory';
import type { SyncCycleResult, SyncEngineStatus, SyncUpdatedEvent } from './contracts';
import type { DeletionTombstones } from './files';
import { entryToBookStateRecord, mergeProgressEntry, retainCachedHistory } from './historyEntries';
import type { SyncHistoryRepository } from './historyRepository';
import type { resolveBookSyncIdentity } from './identity';

interface BackendHistoryActions {
  history: SyncHistoryRepository;
  now: () => number;
  isOnline: () => boolean;
  lastSyncAt: () => number | null;
  setLastBackgroundPullAt: (at: number) => void;
  updateStatus: (patch: Partial<SyncEngineStatus>) => void;
  emitSyncUpdated: (event: SyncUpdatedEvent) => void;
  handleSyncCycleError: (error: unknown) => Promise<SyncCycleResult>;
  syncSettingsWithProvider: (
    provider: SyncProvider,
    dirty: boolean,
    mode: 'push-only' | 'pull-only'
  ) => Promise<number>;
  resolveBookSyncIdentity: (
    meta: BookMetadata,
    entries: readonly ProgressIndexEntry[]
  ) => ReturnType<typeof resolveBookSyncIdentity>;
  readRemoteProgressIndexBundle: (provider: SyncProvider) => Promise<HistorySnapshot>;
  writeRemoteProgressIndex: (
    provider: SyncProvider,
    entries: ProgressIndexEntry[],
    tombstones: DeletionTombstones,
    initializeEmpty: boolean
  ) => Promise<void>;
  recordSessionBaseUpdatedAt: (path: string, at: number) => void;
  emitRemoteStateAdopted: (state: BookStateRecord, previous?: BookStateRecord) => void;
}

export async function replaceBackendHistory(
  actions: BackendHistoryActions,
  targetProvider: SyncProvider,
  backendId: string | null,
  startEmpty: boolean
): Promise<SyncCycleResult> {
  if (!backendId) {
    return {
      outcome: 'no-provider',
      lastSyncAt: actions.lastSyncAt(),
      syncedBooks: 0,
      pulledBooks: 0,
      conflicts: 0,
    };
  }

  const unavailable = await checkBackendAvailability(actions, targetProvider);
  if (unavailable) return unavailable;
  beginBackendChange(actions);
  try {
    const switchQueue = await listSyncQueue();
    if (startEmpty) return await startEmptyBackend(actions, backendId, switchQueue);
    return await adoptBackendHistory(actions, targetProvider, backendId, switchQueue);
  } catch (err) {
    return actions.handleSyncCycleError(err);
  }
}

export async function pushLocalHistory(
  actions: BackendHistoryActions,
  provider: SyncProvider | null,
  backendId: string | null,
  initializeEmpty: boolean
): Promise<SyncCycleResult> {
  if (!provider || !backendId) {
    const queue = await listSyncQueue();
    actions.updateStatus({ pendingCount: queue.length, lastOutcome: 'no-provider' });
    return {
      outcome: 'no-provider',
      lastSyncAt: actions.lastSyncAt(),
      syncedBooks: 0,
      pulledBooks: 0,
      conflicts: 0,
    };
  }
  const unavailable = await checkBackendAvailability(actions, provider);
  if (unavailable) return unavailable;
  beginBackendChange(actions);
  try {
    const pushQueue = await listSyncQueue();
    const { localIndex, localTombstones, sortedIndex, nextTombstones, acknowledgements } =
      await prepareLocalHistoryUpload(actions);
    await actions.writeRemoteProgressIndex(provider, sortedIndex, nextTombstones, initializeEmpty);
    await actions.history.commitHistory(
      { entries: localIndex, tombstones: localTombstones },
      { entries: sortedIndex, tombstones: nextTombstones }
    );
    for (const [hash, ts] of acknowledgements) actions.recordSessionBaseUpdatedAt(hash, ts);
    const settingsTs = await actions.syncSettingsWithProvider(provider, true, 'push-only');
    const assetRes = await syncCustomAssetsWithProvider(provider, 'push-local');
    return await completeBackendSwitch(
      actions,
      {
        backendId,
        entries: sortedIndex,
        tombstones: nextTombstones,
        settingsUpdatedAt: settingsTs,
      },
      pushQueue,
      assetRes,
      { pulledBooks: 0, syncedBooks: sortedIndex.length }
    );
  } catch (err) {
    return actions.handleSyncCycleError(err);
  }
}

async function checkBackendAvailability(
  actions: BackendHistoryActions,
  provider: SyncProvider
): Promise<SyncCycleResult | undefined> {
  if (!actions.isOnline()) {
    const remainingQueue = await listSyncQueue();
    actions.updateStatus({ pendingCount: remainingQueue.length, lastOutcome: 'offline' });
    return {
      outcome: 'offline',
      lastSyncAt: actions.lastSyncAt(),
      syncedBooks: 0,
      pulledBooks: 0,
      conflicts: 0,
    };
  }

  let authed = false;
  try {
    authed = await provider.isAuthenticated();
  } catch {
    authed = false;
  }
  if (!authed) {
    const remainingQueue = await listSyncQueue();
    actions.updateStatus({
      pendingCount: remainingQueue.length,
      lastOutcome: 'unauthenticated',
      lastErrorCode: 'AUTH_EXPIRED',
      lastErrorProvider: provider.providerType,
    });
    return {
      outcome: 'unauthenticated',
      lastSyncAt: actions.lastSyncAt(),
      syncedBooks: 0,
      pulledBooks: 0,
      conflicts: 0,
      errorCode: 'AUTH_EXPIRED',
      errorProvider: provider.providerType,
    };
  }
}

function beginBackendChange(actions: BackendHistoryActions) {
  actions.updateStatus({
    isSyncing: true,
    lastError: undefined,
    lastErrorCode: undefined,
    lastErrorProvider: undefined,
  });
}

async function startEmptyBackend(
  actions: BackendHistoryActions,
  backendId: string,
  switchQueue: SyncQueueItem[]
): Promise<SyncCycleResult> {
  const [localIndexBefore, localTombstones, localBooks, localStates] = await Promise.all([
    getPersistedProgressIndex(),
    getPersistedTombstones(),
    listBooks(),
    listBookStates(),
  ]);
  const stateByHash = new Map(localStates.map((s) => [s.pathHash, s]));
  const prevByBookId = new Map(localIndexBefore.map((e) => [e.bookId, e]));
  const cachedOnlyEntries: ProgressIndexEntry[] = [];

  for (const meta of localBooks) {
    const st = stateByHash.get(meta.pathHash);
    const { bookId, contentHash, updatedMeta } = await actions.resolveBookSyncIdentity(meta, []);
    const entry = retainCachedHistory(
      updatedMeta,
      st,
      bookId,
      contentHash,
      prevByBookId.get(bookId)
    );
    if (entry) cachedOnlyEntries.push(entry);
  }

  await actions.history.commitHistory(
    { entries: localIndexBefore, tombstones: localTombstones },
    { entries: cachedOnlyEntries, tombstones: {} }
  );
  await deleteSyncQueueItems(switchQueue.flatMap((q) => q.id ?? []));

  const finishedAt = actions.now();
  actions.setLastBackgroundPullAt(finishedAt);
  writePersistedLastSyncAt(backendId, finishedAt);
  await putSyncBackendBaseline({
    backendId,
    entries: [],
    tombstones: {},
    lastSyncAt: finishedAt,
    settingsUpdatedAt: getSyncedSettingsUpdatedAt(),
  });

  actions.updateStatus({
    isSyncing: false,
    lastSyncAt: finishedAt,
    pendingCount: (await listSyncQueue()).length,
    lastOutcome: 'synced',
    lastError: undefined,
    lastErrorCode: undefined,
    lastErrorProvider: undefined,
  });

  actions.emitSyncUpdated({
    reason: 'sync-cycle',
    pulledBooks: 0,
    syncedBooks: 0,
  });

  return {
    outcome: 'synced',
    lastSyncAt: finishedAt,
    syncedBooks: 0,
    pulledBooks: 0,
    conflicts: 0,
  };
}

async function adoptBackendHistory(
  actions: BackendHistoryActions,
  targetProvider: SyncProvider,
  backendId: string,
  switchQueue: SyncQueueItem[]
): Promise<SyncCycleResult> {
  const [remoteBundle, localIndexBefore, localTombstones, localBooks, localStates] =
    await Promise.all([
      actions.readRemoteProgressIndexBundle(targetProvider),
      getPersistedProgressIndex(),
      getPersistedTombstones(),
      listBooks(),
      listBookStates(),
    ]);

  const nextMap = new Map<string, ProgressIndexEntry>();
  await mergeCachedCloudHistory(actions, nextMap, {
    remoteBundle,
    localIndexBefore,
    localBooks,
    localStates,
  });

  await actions.history.commitHistory(
    { entries: localIndexBefore, tombstones: localTombstones },
    { entries: [...nextMap.values()], tombstones: remoteBundle.tombstones }
  );
  const settingsTs = await actions.syncSettingsWithProvider(targetProvider, false, 'pull-only');
  const assetRes = await syncCustomAssetsWithProvider(targetProvider, 'pull-cloud');
  return await completeBackendSwitch(
    actions,
    {
      backendId,
      entries: remoteBundle.entries,
      tombstones: remoteBundle.tombstones,
      settingsUpdatedAt: settingsTs,
    },
    switchQueue,
    assetRes,
    { pulledBooks: remoteBundle.entries.length, syncedBooks: 0 }
  );
}

async function mergeCachedCloudHistory(
  actions: BackendHistoryActions,
  nextMap: Map<string, ProgressIndexEntry>,
  {
    remoteBundle,
    localIndexBefore,
    localBooks,
    localStates,
  }: {
    remoteBundle: HistorySnapshot;
    localIndexBefore: ProgressIndexEntry[];
    localBooks: BookMetadata[];
    localStates: BookStateRecord[];
  }
) {
  const stateByHash = new Map(localStates.map((state) => [state.pathHash, state]));
  for (const remoteEntry of remoteBundle.entries) {
    const tombAt = remoteBundle.tombstones[remoteEntry.bookId];
    if (tombAt !== undefined && remoteEntry.t <= tombAt) {
      continue;
    }
    nextMap.set(remoteEntry.bookId, remoteEntry);
  }

  const prevByBookId = new Map(localIndexBefore.map((e) => [e.bookId, e]));
  // Always keep books physically cached on this device!
  for (const meta of localBooks) {
    const st = stateByHash.get(meta.pathHash);
    const { bookId, contentHash, updatedMeta } = await actions.resolveBookSyncIdentity(
      meta,
      remoteBundle.entries
    );
    const existingRemote = nextMap.get(bookId);
    const localEntry = retainCachedHistory(
      updatedMeta,
      st,
      bookId,
      contentHash,
      prevByBookId.get(bookId)
    );
    if (existingRemote) {
      await adoptCloudBookState(actions, meta, updatedMeta, st, existingRemote);
    } else if (localEntry && localEntry.t > (remoteBundle.tombstones[bookId] ?? -Infinity)) {
      nextMap.set(bookId, localEntry);
    }
  }
}

async function adoptCloudBookState(
  actions: BackendHistoryActions,
  meta: BookMetadata,
  updatedMeta: BookMetadata,
  st: BookStateRecord | undefined,
  existingRemote: ProgressIndexEntry
) {
  const adopted = entryToBookStateRecord(updatedMeta.pathHash, existingRemote);
  const tx = (await getFolioDB()).transaction(['states', 'books'], 'readwrite');
  const current = await tx.objectStore('states').get(meta.pathHash);
  if (
    isSameCachedEdition(meta, await tx.objectStore('books').get(meta.pathHash)) &&
    JSON.stringify(current) === JSON.stringify(st)
  ) {
    await tx.objectStore('states').put(adopted);
    await tx.done;
    actions.recordSessionBaseUpdatedAt(meta.pathHash, adopted.updatedAt);
    actions.emitRemoteStateAdopted(adopted, st);
  }
}

async function prepareLocalHistoryUpload(actions: BackendHistoryActions) {
  const acknowledgements = new Map<string, number>();
  const [localIndex, localTombstones, localBooks, localStates] = await Promise.all([
    getPersistedProgressIndex(),
    getPersistedTombstones(),
    listBooks(),
    listBookStates(),
  ]);

  const stateByHash = new Map(localStates.map((s) => [s.pathHash, s]));
  const nextTombstones: DeletionTombstones = { ...localTombstones };
  const indexMap = new Map<string, ProgressIndexEntry>();

  seedLocalHistory(localIndex, indexMap, nextTombstones);

  for (const meta of localBooks) {
    const st = stateByHash.get(meta.pathHash);
    if (meta.cachedWithoutReading || (!st && !(meta.lastOpenedAt > 0))) continue;
    const { bookId, contentHash, updatedMeta } = await actions.resolveBookSyncIdentity(
      meta,
      Array.from(indexMap.values())
    );
    const included = planLocalEntry(
      updatedMeta,
      st,
      bookId,
      contentHash,
      indexMap.get(bookId),
      nextTombstones
    );
    if (!included) continue;
    indexMap.set(bookId, included);
    acknowledgements.set(updatedMeta.pathHash, included.stateUpdatedAt ?? included.t);
  }

  const sortedIndex = sortProgressIndexEntries(Array.from(indexMap.values()));
  return { localIndex, localTombstones, sortedIndex, nextTombstones, acknowledgements };
}

function seedLocalHistory(
  localIndex: ProgressIndexEntry[],
  indexMap: Map<string, ProgressIndexEntry>,
  nextTombstones: DeletionTombstones
) {
  for (const entry of localIndex) {
    const tombAt = nextTombstones[entry.bookId];
    if (tombAt !== undefined && entry.t <= tombAt) {
      continue;
    }
    if (tombAt !== undefined && entry.t > tombAt) {
      delete nextTombstones[entry.bookId];
    }
    indexMap.set(entry.bookId, entry);
  }
}

function planLocalEntry(
  updatedMeta: BookMetadata,
  st: BookStateRecord | undefined,
  bookId: string,
  contentHash: string,
  existing: ProgressIndexEntry | undefined,
  nextTombstones: DeletionTombstones
) {
  const effectiveState: BookStateRecord = st ?? {
    pathHash: updatedMeta.pathHash,
    updatedAt: updatedMeta.lastOpenedAt,
    percent: 0,
    syncBookId: bookId,
  };
  const tombAt = nextTombstones[bookId];
  const localTs = Math.max(updatedMeta.lastOpenedAt || 0, effectiveState.updatedAt || 0);
  if (tombAt !== undefined) {
    if (localTs <= tombAt) return;
    delete nextTombstones[bookId];
  }
  const localEntry = buildLocalProgressIndexEntry(updatedMeta, effectiveState, bookId, contentHash);
  return existing && !st
    ? {
        ...existing,
        t: Math.max(existing.t, localTs),
        stateUpdatedAt: existing.stateUpdatedAt ?? existing.t,
        ...mergeProgressMetadata(existing, localEntry),
      }
    : existing
      ? mergeProgressEntry(localEntry, existing)
      : localEntry;
}

async function completeBackendSwitch(
  actions: BackendHistoryActions,
  baseline: Omit<SyncBackendBaseline, 'lastSyncAt'>,
  queue: SyncQueueItem[],
  assets: AssetSyncResult,
  counts: Pick<SyncCycleResult, 'pulledBooks' | 'syncedBooks'>
): Promise<SyncCycleResult> {
  const assetWarning =
    assets.warnings.length > 0 ? assets.warnings.slice(0, 2).join('; ') : undefined;
  await deleteSyncQueueItems(
    queue
      .filter((q) => q.type !== 'custom-assets' || !assets.failedCount)
      .flatMap((q) => q.id ?? [])
  );

  const finishedAt = actions.now();
  actions.setLastBackgroundPullAt(finishedAt);
  writePersistedLastSyncAt(baseline.backendId, finishedAt);
  await putSyncBackendBaseline({ ...baseline, lastSyncAt: finishedAt });

  actions.updateStatus({
    isSyncing: false,
    lastSyncAt: finishedAt,
    pendingCount: (await listSyncQueue()).length,
    lastOutcome: 'synced',
    lastAssetWarning: assetWarning,
    lastError: undefined,
    lastErrorCode: undefined,
    lastErrorProvider: undefined,
  });

  actions.emitSyncUpdated({ reason: 'sync-cycle', ...counts });

  return {
    outcome: 'synced',
    lastSyncAt: finishedAt,
    ...counts,
    conflicts: 0,
    ...(assetWarning ? { assetWarning } : {}),
  };
}
