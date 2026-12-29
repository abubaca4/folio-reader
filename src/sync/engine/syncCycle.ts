import type { BookStateRecord } from '@/types/book';
import {
  deleteSyncQueueItems,
  getSyncBackendBaseline,
  listSyncQueue,
  putSyncBackendBaseline,
  writePersistedLastSyncAt,
} from '@/storage/db';
import type { SyncQueueItem } from '@/types/book';
import type { SyncProvider } from '@/storage/providers';
import { type AssetSyncResult, syncCustomAssetsWithProvider } from '../assetSync';
import type { ProgressIndexEntry } from '../bookIdentity';
import type { HistorySnapshot } from '../localHistory';
import type { SyncCycleResult, SyncEngineStatus, SyncUpdatedEvent } from './contracts';
import type { HistoryMergeOptions, mergeHistory } from './historyMerge';

export interface SyncCycleOptions {
  forcePull?: boolean;
  fullPush?: boolean;
  openedBook?: { pathHash: string; baseUpdatedAt: number };
  pollReaderProgress?: () => boolean;
}

interface SyncCycleActions {
  now: () => number;
  isOnline: () => boolean;
  lastSyncAt: () => number | null;
  getSyncProvider: () => SyncProvider | null;
  resolveBackendKey: (provider: SyncProvider | null, id?: string) => string | null;
  updateStatus: (patch: Partial<SyncEngineStatus>) => void;
  emitSyncUpdated: (event: SyncUpdatedEvent) => void;
  setLastBackgroundPullAt: (at: number) => void;
  handleSyncCycleError: (error: unknown) => Promise<SyncCycleResult>;
  syncSettingsWithProvider: (
    provider: SyncProvider,
    dirty: boolean,
    mode: 'merge'
  ) => Promise<number>;
  mergeHistory: (
    provider: SyncProvider,
    baseline: HistorySnapshot | null,
    options: HistoryMergeOptions
  ) => ReturnType<typeof mergeHistory>;
  sweepCachedEditions: (
    entries: ProgressIndexEntry[],
    backendId: string,
    previousStates: Map<string, BookStateRecord>
  ) => Promise<{ updated: number; failed: number }>;
}

const QUEUE_TYPE_SETTINGS = 'settings';
const QUEUE_TYPE_CUSTOM_ASSETS = 'custom-assets';

export async function runSyncCycle(
  actions: SyncCycleActions,
  options?: SyncCycleOptions,
  targetProvider?: SyncProvider,
  targetId?: string
): Promise<SyncCycleResult> {
  const prepared = await prepareCycle(actions, options, targetProvider, targetId);
  if (prepared.early) return prepared.early;
  const { queue, provider, backendId, baseline, forcePull, shouldFullPush, pollReaderProgress } =
    prepared;
  const { openedBook } = options ?? {};
  try {
    const history = await actions.mergeHistory(provider, baseline, {
      useSession: !targetProvider,
      openedBook,
      pollReaderProgress,
    });
    if (!history) return await finishHistoryCycle(actions, queue);
    const { sortedIndex, mergedTombstones } = history;
    // Record the acknowledged common ancestor even if a subsequent settings or asset request fails.
    await putSyncBackendBaseline({
      backendId,
      entries: sortedIndex,
      tombstones: mergedTombstones,
      lastSyncAt: baseline?.lastSyncAt ?? 0,
      settingsUpdatedAt: baseline?.settingsUpdatedAt,
    });
    // Only a regular pull checks cached editions. Reader open and backend migration handle their own files.
    const sweep =
      forcePull && !openedBook && !targetProvider
        ? await actions.sweepCachedEditions(
            history.remoteEntries,
            backendId,
            history.previousStates
          )
        : { updated: 0, failed: 0 };
    if (openedBook || pollReaderProgress) {
      return await finishHistoryCycle(actions, queue, history, Boolean(openedBook || baseline));
    }
    const settings = await syncSettingsAndAssets(actions, provider, queue, shouldFullPush);
    return await finishSyncCycle(actions, { backendId, history, forcePull, sweep, settings });
  } catch (err) {
    return actions.handleSyncCycleError(err);
  }
}

async function prepareCycle(
  actions: SyncCycleActions,
  options?: SyncCycleOptions,
  targetProvider?: SyncProvider,
  targetId?: string
) {
  const queue = await listSyncQueue();
  const provider = targetProvider ?? actions.getSyncProvider();
  const backendId = actions.resolveBackendKey(provider, targetId);

  if (!provider || !backendId) {
    actions.updateStatus({ pendingCount: queue.length, lastOutcome: 'no-provider' });
    return {
      early: {
        outcome: 'no-provider',
        lastSyncAt: actions.lastSyncAt(),
        syncedBooks: 0,
        pulledBooks: 0,
        conflicts: 0,
      } satisfies SyncCycleResult,
    };
  }

  const baseline = await getSyncBackendBaseline(backendId).catch(() => null);
  const { forcePull: requestedPull, fullPush, pollReaderProgress: requestedPoll } = options ?? {};
  const forcePull = Boolean(requestedPull || fullPush);
  const shouldFullPush = Boolean(fullPush || (requestedPull && baseline === null));

  const pendingCount = queue.length;
  // Work queued after the scheduler's count still gets a regular flush.
  const pollReaderProgress = pendingCount === 0 ? requestedPoll : undefined;
  const early = await checkCycleAvailability(actions, provider, {
    pendingCount,
    shouldSync: forcePull || Boolean(pollReaderProgress),
    lastSyncAt: baseline?.lastSyncAt,
  });
  if (early) return { early };
  actions.updateStatus({
    isSyncing: true,
    pendingCount: queue.length,
    lastError: undefined,
    lastErrorCode: undefined,
    lastErrorProvider: undefined,
  });

  return { queue, provider, backendId, baseline, forcePull, shouldFullPush, pollReaderProgress };
}

async function checkCycleAvailability(
  actions: SyncCycleActions,
  provider: SyncProvider,
  {
    pendingCount,
    shouldSync,
    lastSyncAt,
  }: { pendingCount: number; shouldSync: boolean; lastSyncAt?: number }
): Promise<SyncCycleResult | undefined> {
  const result = (outcome: SyncCycleResult['outcome']): SyncCycleResult => ({
    outcome,
    lastSyncAt: lastSyncAt ?? actions.lastSyncAt(),
    syncedBooks: 0,
    pulledBooks: 0,
    conflicts: 0,
  });
  if (!actions.isOnline()) {
    actions.updateStatus({ pendingCount, lastOutcome: 'offline' });
    return result('offline');
  }
  if (pendingCount === 0 && !shouldSync) return result('noop-clean');
  let authed = false;
  try {
    authed = await provider.isAuthenticated();
  } catch {
    authed = false;
  }
  if (!authed) {
    actions.updateStatus({ pendingCount, lastOutcome: 'unauthenticated' });
    return result('unauthenticated');
  }
}

async function finishHistoryCycle(
  actions: SyncCycleActions,
  queue: SyncQueueItem[],
  history?: FinishedCycle['history'],
  notifyEvenIfEmpty = false
): Promise<SyncCycleResult> {
  const progressItems = queue.filter(
    (q) => q.type === 'book-state' || q.type === 'progress-index' || q.type === 'recent'
  );
  await deleteSyncQueueItems(progressItems.flatMap((q) => q.id ?? []));
  actions.updateStatus({
    isSyncing: false,
    lastOutcome: 'synced',
    pendingCount: (await listSyncQueue()).length,
  });
  const syncedBooks = history?.syncedBooks ?? 0;
  const pulledBooks = history?.pulledBookIds.size ?? 0;
  if (
    history &&
    (notifyEvenIfEmpty ||
      history.sortedIndex.length ||
      Object.keys(history.mergedTombstones).length)
  ) {
    actions.emitSyncUpdated({ reason: 'remote-state', syncedBooks, pulledBooks });
  }
  return {
    outcome: 'synced',
    lastSyncAt: actions.lastSyncAt(),
    syncedBooks,
    pulledBooks,
    conflicts: 0,
  };
}

async function syncSettingsAndAssets(
  actions: SyncCycleActions,
  provider: SyncProvider,
  queue: SyncQueueItem[],
  shouldFullPush: boolean
) {
  const settingsDirty = shouldFullPush || queue.some((q) => q.type === QUEUE_TYPE_SETTINGS);
  const completedItemIds = queue
    .filter((q) => q.type !== QUEUE_TYPE_SETTINGS && q.type !== QUEUE_TYPE_CUSTOM_ASSETS)
    .flatMap((q) => q.id ?? []);
  const settingsTs = await actions.syncSettingsWithProvider(provider, settingsDirty, 'merge');
  if (settingsDirty) {
    for (const q of queue) {
      if (q.type === QUEUE_TYPE_SETTINGS && q.id !== undefined) {
        completedItemIds.push(q.id);
      }
    }
  }

  const assetRes: AssetSyncResult = await syncCustomAssetsWithProvider(provider, 'merge');
  if (assetRes.failedCount === 0) {
    for (const q of queue) {
      if (q.type === QUEUE_TYPE_CUSTOM_ASSETS && q.id !== undefined) {
        completedItemIds.push(q.id);
      }
    }
  }
  const assetWarning =
    assetRes.warnings.length > 0 ? assetRes.warnings.slice(0, 2).join('; ') : undefined;
  const assetsChanged =
    assetRes.uploaded > 0 ||
    assetRes.downloaded > 0 ||
    assetRes.deletedLocally > 0 ||
    assetRes.deletedRemotely > 0;

  return { settingsTs, assetWarning, assetsChanged, completedItemIds };
}

interface FinishedCycle {
  backendId: string;
  history: NonNullable<Awaited<ReturnType<typeof mergeHistory>>>;
  forcePull: boolean;
  sweep: { updated: number; failed: number };
  settings: Awaited<ReturnType<typeof syncSettingsAndAssets>>;
}

async function finishSyncCycle(
  actions: SyncCycleActions,
  result: FinishedCycle
): Promise<SyncCycleResult> {
  const { backendId, history, sweep, settings } = result;
  const { syncedBooks, pulledBookIds, sortedIndex, mergedTombstones } = history;
  const { completedItemIds, settingsTs, assetWarning } = settings;
  const { updated: updatedCachedBooks, failed: failedBookUpdates } = sweep;
  await deleteSyncQueueItems(completedItemIds);
  const remainingQueue = await listSyncQueue();
  const finishedAt = actions.now();
  actions.setLastBackgroundPullAt(finishedAt);
  writePersistedLastSyncAt(backendId, finishedAt);
  await putSyncBackendBaseline({
    backendId,
    entries: sortedIndex,
    tombstones: mergedTombstones,
    lastSyncAt: finishedAt,
    settingsUpdatedAt: settingsTs,
  });

  actions.updateStatus({
    isSyncing: false,
    lastSyncAt: finishedAt,
    pendingCount: remainingQueue.length,
    lastOutcome: 'synced',
    lastAssetWarning: assetWarning,
    lastError: undefined,
    lastErrorCode: undefined,
    lastErrorProvider: undefined,
  });

  if (shouldNotifyAfterSync(result)) {
    actions.emitSyncUpdated({
      reason: 'sync-cycle',
      pulledBooks: pulledBookIds.size,
      syncedBooks,
    });
  }

  return {
    outcome: 'synced',
    lastSyncAt: finishedAt,
    syncedBooks,
    pulledBooks: pulledBookIds.size,
    conflicts: 0,
    ...(updatedCachedBooks > 0 ? { updatedBooks: updatedCachedBooks } : {}),
    ...(failedBookUpdates ? { failedBookUpdates } : {}),
    ...(assetWarning ? { assetWarning } : {}),
  };
}

function shouldNotifyAfterSync({ forcePull, history, settings, sweep }: FinishedCycle): boolean {
  return (
    forcePull ||
    history.syncedBooks > 0 ||
    history.pulledBookIds.size > 0 ||
    history.indexChanged ||
    settings.assetsChanged ||
    sweep.updated > 0
  );
}
