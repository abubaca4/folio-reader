import { getPlatform } from '@/platform';
import type { HeavyComputeAdapter, LocalFileStore } from '@/platform/types';
import {
  clearPersistedSyncCache,
  clearSyncQueue,
  enqueueSyncItem,
  readPersistedLastSyncAt,
  writePersistedLastSyncAt,
} from '@/storage/db';
import type { BookSourceProvider, SyncProvider } from '@/storage/providers';
import type { BookMetadata, BookStateRecord, SyncQueueItem } from '@/types/book';
import type { SyncedReaderSettings } from '@/types/reader';
import type { ProgressIndexEntry } from './bookIdentity';
import { getCloudSyncEngine, setCloudSyncEngine } from './currentEngine';
import { pushLocalHistory, replaceBackendHistory } from './engine/backendHistory';
import {
  handleSyncCycleError,
  loadBackendStatus,
  probeSyncBackend,
  resolveBackendKey,
} from './engine/backendStatus';
import type {
  CloudSyncEngineOptions,
  RemoteBookUpdateResult,
  SyncBackendProbeResult,
  SyncBackendSwitchStrategy,
  SyncCycleResult,
  SyncEngineStatus,
  SyncUpdatedEvent,
} from './engine/contracts';
import { absorbDuplicateLocalBooks } from './engine/duplicateEditions';
import { PROGRESS_INDEX_PATH, SYNC_SETTINGS_PATH, type DeletionTombstones } from './engine/files';
import {
  pruneOldHistoryEntries,
  removeBookFromHistory,
  type HistoryRemovalTarget,
} from './engine/historyMaintenance';
import { mergeHistory, type HistoryMergeOptions } from './engine/historyMerge';
import { SyncHistoryRepository } from './engine/historyRepository';
import { resolveBookSyncIdentity } from './engine/identity';
import {
  clearSyncUpdatedSubscribers,
  SyncNotifications,
  type SyncEventHandlers,
} from './engine/notifications';
import { RemoteEditionUpdates } from './engine/remoteEditions';
import { countPendingSyncItems, SyncScheduler } from './engine/scheduler';
import { syncSettingsWithProvider } from './engine/settings';
import { runSyncCycle, type SyncCycleOptions } from './engine/syncCycle';
import type { HistorySnapshot } from './localHistory';

export { PROGRESS_INDEX_PATH, SYNC_SETTINGS_PATH };
export type {
  DeletionTombstones,
  RemoteProgressIndexFile,
  RemoteSettingsFile,
} from './engine/files';
export const DEFAULT_SYNC_INTERVAL_MS = 60_000;

const QUEUE_TYPE_BOOK_STATE = 'book-state';
const QUEUE_TYPE_SETTINGS = 'settings';
const QUEUE_TYPE_PROGRESS_INDEX = 'progress-index';
const QUEUE_TYPE_CUSTOM_ASSETS = 'custom-assets';

export type {
  CloudSyncEngineOptions,
  RemoteBookUpdateResult,
  SyncBackendProbeResult,
  SyncBackendSwitchStrategy,
  SyncConflictEvent,
  SyncCycleResult,
  SyncEngineStatus,
  SyncUpdatedEvent,
} from './engine/contracts';

export class CloudSyncEngine {
  private readonly getSyncProvider: () => SyncProvider | null;
  private readonly getActiveSyncSourceId?: () => string | null;
  private readonly getBookSourceProviders?: () => BookSourceProvider[];
  private readonly fileStoreOverride?: LocalFileStore;
  private readonly computeOverride?: HeavyComputeAdapter;
  private readonly isOnline: () => boolean;
  private readonly now: () => number;
  private readonly syncIntervalMs: number;

  private readonly notifications: SyncNotifications;
  private readonly onSyncedSettingsApplied?: (settings: SyncedReaderSettings) => void;

  private readonly sessionBaseMap = new Map<string, number>();
  private readonly remoteEditions: RemoteEditionUpdates;
  private readonly scheduler = new SyncScheduler({
    getSyncProvider: () => this.getSyncProvider(),
    isOnline: () => this.isOnline(),
    now: () => this.now(),
    intervalMs: () => this.syncIntervalMs,
    lastSyncAt: () => this.status.lastSyncAt,
    runSyncCycle: (options) => this.runSyncCycle(options),
    syncNow: (options) => this.syncNow(options),
    syncIfStale: () => this.syncIfStale(),
    flushIfDirty: () => this.flushIfDirty(),
    markBookStateDirty: (path) => this.markBookStateDirty(path),
    markSettingsDirty: () => this.markSettingsDirty(),
  });
  private readonly history = new SyncHistoryRepository(
    () => this.fileStore,
    () => this.compute,
    () => this.getSyncProvider(),
    () => this.isOnline()
  );

  private readonly historyMaintenance = {
    getFileStore: () => this.fileStore,
    now: () => this.now(),
    getProgressIndex: () => this.getCachedOrLoadProgressIndex(),
    recordHistoryDeletions: (ids: Set<string>, at: number) =>
      this.history.recordHistoryDeletions(ids, at),
    notifyHistoryRemoved: () =>
      this.notifications.emitSyncUpdated({
        reason: 'history-removed',
        pulledBooks: 0,
        syncedBooks: 0,
      }),
    markProgressIndexDirty: () => this.markProgressIndexDirty(),
    flushIfDirty: () => this.flushIfDirty(),
  };

  private readonly backendActions = {
    history: this.history,
    now: () => this.now(),
    isOnline: () => this.isOnline(),
    lastSyncAt: () => this.status.lastSyncAt,
    setLastBackgroundPullAt: (at: number) => {
      this.scheduler.lastBackgroundPullAt = at;
    },
    updateStatus: (patch: Partial<SyncEngineStatus>) => this.updateStatus(patch),
    emitSyncUpdated: (event: SyncUpdatedEvent) => this.notifications.emitSyncUpdated(event),
    handleSyncCycleError: (error: unknown) => handleSyncCycleError(this.backendActions, error),
    syncSettingsWithProvider: (
      provider: SyncProvider,
      dirty: boolean,
      mode: 'merge' | 'push-only' | 'pull-only'
    ) => this.syncSettingsWithProvider(provider, dirty, mode),
    resolveBookSyncIdentity: (meta: BookMetadata, index: readonly ProgressIndexEntry[]) =>
      this.resolveBookSyncIdentity(meta, index),
    readRemoteProgressIndexBundle: (provider: SyncProvider) =>
      this.readRemoteProgressIndexBundle(provider),
    writeRemoteProgressIndex: (
      provider: SyncProvider,
      entries: ProgressIndexEntry[],
      tombstones: DeletionTombstones,
      initializeEmpty: boolean
    ) => this.writeRemoteProgressIndex(provider, entries, tombstones, initializeEmpty),
    recordSessionBaseUpdatedAt: (path: string, at: number) =>
      this.recordSessionBaseUpdatedAt(path, at),
    emitRemoteStateAdopted: (next: BookStateRecord, previous?: BookStateRecord) =>
      this.notifications.emitRemoteStateAdopted(next, previous),
  };

  private status: SyncEngineStatus = {
    isSyncing: false,
    lastSyncAt: null,
    pendingCount: 0,
    lastOutcome: 'noop-clean',
  };

  constructor(options: CloudSyncEngineOptions) {
    this.getSyncProvider = options.getSyncProvider;
    this.getActiveSyncSourceId = options.getActiveSyncSourceId;
    this.getBookSourceProviders = options.getBookSourceProviders;
    this.fileStoreOverride = options.fileStore;
    this.computeOverride = options.compute;
    this.isOnline =
      options.isOnline ??
      (() =>
        typeof navigator !== 'undefined' && typeof navigator.onLine === 'boolean'
          ? navigator.onLine
          : true);
    this.now = options.now ?? (() => Date.now());
    this.syncIntervalMs = options.syncIntervalMs ?? DEFAULT_SYNC_INTERVAL_MS;
    this.notifications = new SyncNotifications(options);
    this.remoteEditions = new RemoteEditionUpdates({
      getFileStore: () => this.fileStore,
      getBookSourceProviders: options.getBookSourceProviders
        ? () => this.getBookSourceProviders!()
        : undefined,
      reparse: options.reparseBook,
      isOnline: () => this.isOnline(),
      now: () => this.now(),
      markBookStateDirty: (path) => this.markBookStateDirty(path),
      emitRemoteBookUpdated: (meta, state) => this.notifications.emitRemoteBookUpdated(meta, state),
    });
    this.onSyncedSettingsApplied = options.onSyncedSettingsApplied;
    const initialProvider = this.getSyncProvider();
    this.status.lastSyncAt = readPersistedLastSyncAt(this.resolveBackendKey(initialProvider));
  }

  private resolveBackendKey(
    provider: SyncProvider | null,
    explicitBackendId?: string
  ): string | null {
    return resolveBackendKey(provider, explicitBackendId, () => this.getActiveSyncSourceId?.());
  }

  private get fileStore(): LocalFileStore {
    return this.fileStoreOverride ?? getPlatform().fileStore;
  }

  private get compute(): HeavyComputeAdapter {
    return this.computeOverride ?? getPlatform().compute;
  }

  hasConfiguredSyncProvider(): boolean {
    return Boolean(this.getSyncProvider());
  }

  getStatus(): SyncEngineStatus {
    return { ...this.status };
  }

  getCachedProgressIndex(): readonly ProgressIndexEntry[] {
    return this.history.cachedProgressIndex ?? [];
  }

  recordSessionBaseUpdatedAt(pathHash: string, updatedAt: number): void {
    this.sessionBaseMap.set(pathHash, updatedAt);
  }

  getSessionBaseUpdatedAt(pathHash: string): number {
    return this.sessionBaseMap.get(pathHash) ?? 0;
  }

  subscribeEvents(handlers: SyncEventHandlers): () => void {
    return this.notifications.subscribeEvents(handlers);
  }

  onSyncUpdated(listener: (event: SyncUpdatedEvent) => void): () => void {
    return this.subscribeEvents({ onSyncUpdated: listener });
  }

  private updateStatus(patch: Partial<SyncEngineStatus>): void {
    this.status = { ...this.status, ...patch };
    this.notifications.emitStatusChange({ ...this.status });
  }

  /**
   * Queue a local book's reading state for cloud upload. Persisted safely in IndexedDB
   * so offline edits flush automatically when connectivity returns.
   */
  markBookStateDirty(pathHash: string): Promise<void> {
    return this.markSyncItemDirty(QUEUE_TYPE_BOOK_STATE, pathHash);
  }

  markSettingsDirty(): Promise<void> {
    return this.markSyncItemDirty(QUEUE_TYPE_SETTINGS);
  }

  markProgressIndexDirty(): Promise<void> {
    return this.markSyncItemDirty(QUEUE_TYPE_PROGRESS_INDEX);
  }

  markAssetsDirty(): Promise<void> {
    return this.markSyncItemDirty(QUEUE_TYPE_CUSTOM_ASSETS);
  }

  private async markSyncItemDirty(type: SyncQueueItem['type'], pathHash?: string): Promise<void> {
    await enqueueSyncItem({
      type,
      ...(pathHash === undefined ? {} : { pathHash }),
      createdAt: this.now(),
    });
    this.updateStatus({ pendingCount: await countPendingSyncItems() });
  }

  async resolveBookSyncIdentity(meta: BookMetadata, remoteIndex: readonly ProgressIndexEntry[]) {
    return resolveBookSyncIdentity(this.fileStore, meta, remoteIndex);
  }

  async readRemoteProgressIndexBundle(provider: SyncProvider) {
    return this.history.readRemoteProgressIndexBundle(provider);
  }

  async readRemoteProgressIndex(provider: SyncProvider): Promise<ProgressIndexEntry[]> {
    const { entries } = await this.readRemoteProgressIndexBundle(provider);
    return entries;
  }

  async writeRemoteProgressIndex(
    provider: SyncProvider,
    entries: ProgressIndexEntry[],
    tombstones?: DeletionTombstones,
    initializeEmpty = false
  ): Promise<void> {
    return this.history.writeRemoteProgressIndex(provider, entries, tombstones, initializeEmpty);
  }

  async getCachedOrLoadProgressIndex(): Promise<ProgressIndexEntry[]> {
    return this.history.getCachedOrLoadProgressIndex((provider) =>
      this.readRemoteProgressIndexBundle(provider)
    );
  }

  private mergeHistory(
    provider: SyncProvider,
    baseline: HistorySnapshot | null,
    options: HistoryMergeOptions
  ) {
    return mergeHistory(
      {
        history: this.history,
        getCompute: () => this.compute,
        getFileStore: () => this.fileStore,
        readRemoteProgressIndex: (provider) => this.readRemoteProgressIndex(provider),
        resolveBookSyncIdentity: (meta, index) => this.resolveBookSyncIdentity(meta, index),
        getSessionBase: (path) => this.sessionBaseMap.get(path),
        recordSessionBaseUpdatedAt: (path, at) => this.recordSessionBaseUpdatedAt(path, at),
        emitRemoteStateAdopted: (next, previous) =>
          this.notifications.emitRemoteStateAdopted(next, previous),
      },
      provider,
      baseline,
      options
    );
  }

  private syncSettingsWithProvider(
    provider: SyncProvider,
    localSettingsDirty: boolean,
    mode: 'merge' | 'push-only' | 'pull-only'
  ) {
    return syncSettingsWithProvider(
      provider,
      localSettingsDirty,
      mode,
      this.now,
      this.onSyncedSettingsApplied
    );
  }

  pullOpenedBookState(meta: BookMetadata, sessionBaseUpdatedAt: number) {
    return this.scheduler.pullOpenedBookState(meta, sessionBaseUpdatedAt);
  }

  watchReaderProgress(): () => void {
    return this.scheduler.watchReaderProgress();
  }

  syncNow(options?: { forcePull?: boolean; fullPush?: boolean }): Promise<SyncCycleResult> {
    return this.scheduler.syncNow(options);
  }

  flushIfDirty(): Promise<SyncCycleResult> {
    return this.scheduler.flushIfDirty();
  }

  flushIfDirtyThrottled(minIntervalMs?: number): Promise<SyncCycleResult> {
    return this.scheduler.flushIfDirtyThrottled(minIntervalMs);
  }

  syncIfStale(minIntervalMs?: number): Promise<SyncCycleResult | null> {
    return this.scheduler.syncIfStale(minIntervalMs);
  }

  async notifySyncBackendChanged(backendId: string | null): Promise<void> {
    this.scheduler.lastBackgroundPullAt = 0;
    this.sessionBaseMap.clear();
    await loadBackendStatus(backendId, this.backendActions.updateStatus);
  }

  /**
   * Probes a target sync backend to check authentication and whether `progress-index.json.gz`
   * or `settings.json` already exists on it. Throws `CloudStorageError` / network errors so callers
   * can abort backend switching cleanly without losing the previous backend or local data.
   */
  async probeSyncBackend(
    targetProvider: SyncProvider,
    explicitBackendId?: string
  ): Promise<SyncBackendProbeResult> {
    return probeSyncBackend(
      targetProvider,
      this.resolveBackendKey(targetProvider, explicitBackendId),
      () => this.isOnline(),
      this.history
    );
  }

  /**
   * Explicitly migrates, overwrites, or initializes sync state when switching Active Sync Backend:
   * - `'upload-local'` / `'use-local'`: initialize empty history conditionally / explicitly overwrite cloud history.
   * - `'start-empty'`: clears non-cached remote-only entries (preserving physically cached books), leaving target clean.
   * - `'merge'` / `'merge-upload'`: unions local & remote history (newer wins, no false deletions) and uploads merged result.
   * - `'use-cloud'` / `'load-remote-only'`: replaces non-cached entries with target's remote index (preserving cached books)
   *   and applies target's remote settings if present.
   */
  async switchSyncBackend(
    targetProvider: SyncProvider,
    strategy: SyncBackendSwitchStrategy,
    options?: { backendId?: string; preloadedProbe?: SyncBackendProbeResult }
  ): Promise<SyncCycleResult> {
    return this.scheduler.runExclusive(() =>
      this.runSwitchSyncBackend(targetProvider, strategy, options)
    );
  }

  private async runSwitchSyncBackend(
    targetProvider: SyncProvider,
    strategy: SyncBackendSwitchStrategy,
    options?: { backendId?: string; preloadedProbe?: SyncBackendProbeResult }
  ): Promise<SyncCycleResult> {
    if (strategy === 'upload-local' || strategy === 'use-local') {
      return this.runPushLocalToCloud(
        targetProvider,
        options?.backendId,
        strategy === 'upload-local'
      );
    }

    if (strategy === 'merge' || strategy === 'merge-upload') {
      return this.runSyncCycle(
        { forcePull: true, fullPush: true },
        targetProvider,
        options?.backendId
      );
    }
    return replaceBackendHistory(
      this.backendActions,
      targetProvider,
      this.resolveBackendKey(targetProvider, options?.backendId),
      strategy === 'start-empty'
    );
  }

  /**
   * Explicitly uploads the current local reading history (`progress-index.json.gz`) and
   * synced settings (`settings.json`) to the active (or specified) sync backend, updating its baseline.
   */
  async pushLocalToCloud(
    explicitProvider?: SyncProvider,
    explicitBackendId?: string
  ): Promise<SyncCycleResult> {
    return this.scheduler.runExclusive(() =>
      this.runPushLocalToCloud(explicitProvider, explicitBackendId)
    );
  }

  private runPushLocalToCloud(
    explicitProvider?: SyncProvider,
    explicitBackendId?: string,
    initializeEmpty = false
  ): Promise<SyncCycleResult> {
    const provider = explicitProvider ?? this.getSyncProvider();
    return pushLocalHistory(
      this.backendActions,
      provider,
      this.resolveBackendKey(provider, explicitBackendId),
      initializeEmpty
    );
  }

  private runSyncCycle(
    options?: SyncCycleOptions,
    targetProvider?: SyncProvider,
    targetId?: string
  ) {
    return runSyncCycle(
      {
        ...this.backendActions,
        resolveBackendKey: (provider, id) => this.resolveBackendKey(provider, id),
        getSyncProvider: () => this.getSyncProvider(),
        mergeHistory: (provider, baseline, options) =>
          this.mergeHistory(provider, baseline, options),
        sweepCachedEditions: (entries, backendId, previousStates) =>
          this.sweepCachedEditions(entries, backendId, previousStates),
      },
      options,
      targetProvider,
      targetId
    );
  }

  private async sweepCachedEditions(
    remoteEntries: ProgressIndexEntry[],
    backendId: string,
    previousStates: Map<string, BookStateRecord>
  ) {
    const sweep = await this.remoteEditions.downloadChangedCachedBooks(
      remoteEntries,
      backendId,
      (book) => this.checkRemoteBookUpdate(book)
    );
    await absorbDuplicateLocalBooks(remoteEntries, previousStates, {
      getFileStore: () => this.fileStore,
      getBookSourceProviders: () => this.getBookSourceProviders?.(),
      now: () => this.now(),
    });
    return sweep;
  }

  async checkRemoteBookUpdate(
    book: BookMetadata,
    signal?: AbortSignal
  ): Promise<RemoteBookUpdateResult> {
    return this.remoteEditions.checkRemoteBookUpdate(book, signal);
  }

  async removeBookFromHistory(params: HistoryRemovalTarget): Promise<void> {
    return removeBookFromHistory(this.historyMaintenance, params);
  }

  async pruneOldHistoryEntries(maxAgeMs?: number): Promise<{ removedCount: number }> {
    return pruneOldHistoryEntries(this.historyMaintenance, maxAgeMs);
  }

  startLifecycleListeners(): () => void {
    return this.scheduler.startLifecycleListeners();
  }

  stopLifecycleListeners(): void {
    this.scheduler.stopLifecycleListeners();
  }

  async resetLocalSyncState(): Promise<void> {
    this.sessionBaseMap.clear();
    this.history.cachedProgressIndex = null;
    this.scheduler.lastBackgroundPullAt = 0;
    writePersistedLastSyncAt(null, null);
    await clearSyncQueue();
    await clearPersistedSyncCache();
    this.updateStatus({
      pendingCount: 0,
      lastSyncAt: null,
      lastError: undefined,
      lastErrorCode: undefined,
      lastErrorProvider: undefined,
    });
  }
}

export { getCloudSyncEngine };
const globalEngineReadyListeners = new Set<(engine: CloudSyncEngine) => void>();

export function configureCloudSyncEngine(options: CloudSyncEngineOptions): CloudSyncEngine {
  getCloudSyncEngine()?.stopLifecycleListeners();
  const engine = new CloudSyncEngine(options);
  setCloudSyncEngine(engine);
  for (const listener of globalEngineReadyListeners) {
    listener(engine);
  }
  return engine;
}

export { subscribeSyncUpdated } from './engine/notifications';

export function subscribeSyncEngineConfigured(
  listener: (engine: CloudSyncEngine) => void
): () => void {
  globalEngineReadyListeners.add(listener);
  return () => {
    globalEngineReadyListeners.delete(listener);
  };
}

export function resetCloudSyncEngineForTests(): void {
  getCloudSyncEngine()?.stopLifecycleListeners();
  setCloudSyncEngine(null);
  clearSyncUpdatedSubscribers();
  globalEngineReadyListeners.clear();
}
