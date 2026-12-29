import { getBookState, getFolioDB } from '@/storage/db';
import type { SyncProvider } from '@/storage/providers';
import { subscribeSyncedSettingsDirty } from '@/storage/settingsStore';
import type { BookMetadata, BookStateRecord } from '@/types/book';
import type { SyncConflictEvent } from '../syncEngine';
import type { SyncCycleResult } from './contracts';
import type { SyncCycleOptions } from './syncCycle';

interface SyncSchedulerOptions {
  getSyncProvider: () => SyncProvider | null;
  isOnline: () => boolean;
  now: () => number;
  lastSyncAt: () => number | null;
  intervalMs: () => number;
  runSyncCycle: (options?: SyncCycleOptions) => Promise<SyncCycleResult>;
  syncNow: (options?: SyncCycleOptions) => Promise<SyncCycleResult>;
  flushIfDirty: () => Promise<SyncCycleResult>;
  syncIfStale: () => Promise<SyncCycleResult | null>;
  markBookStateDirty: (path: string) => Promise<void>;
  markSettingsDirty: () => Promise<void>;
}

export async function countPendingSyncItems() {
  return (await getFolioDB()).count('syncQueue');
}

export class SyncScheduler {
  private activeSyncPromise: Promise<SyncCycleResult> | null = null;
  private historySync: Promise<SyncCycleResult> | null = null;
  private readonly readerSessions = new Set<symbol>();
  lastBackgroundPullAt = 0;
  private timerId: ReturnType<typeof setTimeout> | null = null;
  private periodicSyncActive = false;
  private lastThrottledFlushAt = 0;
  private cleanupListeners: (() => void) | null = null;

  constructor(private readonly options: SyncSchedulerOptions) {}

  async runExclusive(run: () => Promise<SyncCycleResult>): Promise<SyncCycleResult> {
    while (this.activeSyncPromise) await this.activeSyncPromise.catch(() => {});
    const active = run();
    this.activeSyncPromise = active;
    try {
      return await active;
    } finally {
      this.activeSyncPromise = null;
    }
  }

  /**
   * Pull remote state for a single opened book (e.g. upon opening ReaderView) and apply
   * silent remote adoption or raise a 3-way conflict without clobbering newer edits.
   */
  async pullOpenedBookState(
    meta: BookMetadata,
    sessionBaseUpdatedAt: number
  ): Promise<
    | { outcome: 'remote-adopted'; state: BookStateRecord }
    | { outcome: 'conflict'; conflict: SyncConflictEvent }
    | { outcome: 'up-to-date' | 'skipped' }
  > {
    if (!this.options.getSyncProvider()) return { outcome: 'skipped' };
    if (this.activeSyncPromise) await this.activeSyncPromise;
    await this.options.markBookStateDirty(meta.pathHash);
    if (!this.options.isOnline()) return { outcome: 'skipped' };

    // Opening a book reconciles progress, not settings, fonts or textures. Serialize it
    // with regular cycles so an older pull cannot apply after a successful upload.
    while (this.activeSyncPromise) await this.activeSyncPromise;
    const result = await this.runHistorySync({
      forcePull: true,
      openedBook: {
        pathHash: meta.pathHash,
        baseUpdatedAt: sessionBaseUpdatedAt,
      },
    });
    if (result.outcome !== 'synced') return { outcome: 'skipped' };
    const state = await getBookState(meta.pathHash);
    return state ? { outcome: 'remote-adopted', state } : { outcome: 'up-to-date' };
  }

  watchReaderProgress(): () => void {
    const session = Symbol();
    this.readerSessions.add(session);
    return () => this.readerSessions.delete(session);
  }

  private async runHistorySync(options: SyncCycleOptions): Promise<SyncCycleResult> {
    const run = this.options.runSyncCycle(options);
    this.activeSyncPromise = this.historySync = run;
    try {
      return await run;
    } finally {
      this.activeSyncPromise = this.historySync = null;
    }
  }

  /**
   * Flushes pending dirty items in IndexedDB `syncQueue` AND pulls latest remote index/settings.
   * Silently no-ops while offline or unauthenticated without losing dirty queue items.
   */
  async syncNow(options?: { forcePull?: boolean; fullPush?: boolean }): Promise<SyncCycleResult> {
    // A history-only reconciliation cannot satisfy a queued full sync.
    while (this.historySync) await this.historySync;
    if (this.activeSyncPromise) {
      return this.activeSyncPromise;
    }
    this.activeSyncPromise = this.options.runSyncCycle(options);
    try {
      return await this.activeSyncPromise;
    } finally {
      this.activeSyncPromise = null;
      // Any completed (forced/manual or flushed) cycle postpones the next
      // periodic background sync by a full interval instead of letting the
      // fixed schedule fire right after it.
      this.lastThrottledFlushAt = this.options.now();
      this.schedulePeriodicSync();
    }
  }

  private async runPeriodicSync(): Promise<void> {
    if (!this.options.isOnline() || !this.options.getSyncProvider()) return;
    const lifecycle = this.cleanupListeners;
    const result = await this.options.flushIfDirty();
    if (result.outcome !== 'noop-clean' || this.activeSyncPromise) return;
    const canPoll = () =>
      this.cleanupListeners === lifecycle &&
      this.readerSessions.size > 0 &&
      globalThis.document?.visibilityState === 'visible';
    if (canPoll()) {
      await this.runHistorySync({ pollReaderProgress: canPoll });
    }
  }

  async flushIfDirty(): Promise<SyncCycleResult> {
    if ((await countPendingSyncItems()) === 0) {
      return {
        outcome: 'noop-clean',
        lastSyncAt: this.options.lastSyncAt(),
        syncedBooks: 0,
        pulledBooks: 0,
        conflicts: 0,
      };
    }
    return this.options.syncNow();
  }

  /**
   * Throttled flush for high-frequency triggers (e.g. chapter changes):
   * syncs at most once per `minIntervalMs` no matter how often it is called;
   * dirty items skipped by the throttle stay queued for the periodic tick.
   */
  async flushIfDirtyThrottled(minIntervalMs = 30_000): Promise<SyncCycleResult> {
    if ((await countPendingSyncItems()) === 0) {
      return {
        outcome: 'noop-clean',
        lastSyncAt: this.options.lastSyncAt(),
        syncedBooks: 0,
        pulledBooks: 0,
        conflicts: 0,
      };
    }
    const now = this.options.now();
    if (this.lastThrottledFlushAt > 0 && now - this.lastThrottledFlushAt < minIntervalMs) {
      return {
        outcome: 'noop-clean',
        lastSyncAt: this.options.lastSyncAt(),
        syncedBooks: 0,
        pulledBooks: 0,
        conflicts: 0,
      };
    }
    this.lastThrottledFlushAt = now;
    return this.options.syncNow();
  }

  /** (Re)schedules the next periodic background flush one full interval out. */
  private schedulePeriodicSync(): void {
    if (!this.periodicSyncActive) return;
    if (this.timerId !== null) {
      clearTimeout(this.timerId);
    }
    this.timerId = setTimeout(() => {
      this.timerId = null;
      void this.runPeriodicSync().finally(() => this.schedulePeriodicSync());
    }, this.options.intervalMs());
  }

  /**
   * Throttled lightweight background sync for startup and Library navigation.
   * Pulls latest remote updates without spamming requests on rapid tab switches.
   */
  async syncIfStale(minIntervalMs = 20_000): Promise<SyncCycleResult | null> {
    if (!this.options.getSyncProvider() || !this.options.isOnline()) {
      return null;
    }
    if (this.historySync) return this.options.syncNow({ forcePull: true });
    if (this.activeSyncPromise) return this.activeSyncPromise;
    const elapsed = this.options.now() - this.lastBackgroundPullAt;
    if (this.lastBackgroundPullAt > 0 && elapsed >= 0 && elapsed < minIntervalMs) {
      return null;
    }
    this.lastBackgroundPullAt = this.options.now();
    return this.options.syncNow({ forcePull: true });
  }

  /**
   * Start periodic sync for dirty work and visible readers, and browser lifecycle hooks
   * (`visibilitychange`, `pagehide`, `online`, and synced settings changes).
   */
  startLifecycleListeners(): () => void {
    if (this.cleanupListeners) {
      return this.cleanupListeners;
    }

    const onVisibilityChange = () => {
      if (typeof document === 'undefined') return;
      if (document.visibilityState === 'hidden') {
        void this.options.flushIfDirty();
      } else if (document.visibilityState === 'visible') {
        // Returning to the app: pull anything changed elsewhere (throttled).
        void this.options.syncIfStale();
      }
    };
    const onPageHide = () => {
      void this.options.flushIfDirty();
    };
    const onOnline = () => {
      void this.options.flushIfDirty();
    };

    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibilityChange);
    }
    if (typeof window !== 'undefined') {
      window.addEventListener('pagehide', onPageHide);
      window.addEventListener('online', onOnline);
    }

    const unsubSettings = subscribeSyncedSettingsDirty(() => {
      void this.options.markSettingsDirty();
    });

    this.periodicSyncActive = true;
    this.schedulePeriodicSync();

    const stop = () => {
      this.periodicSyncActive = false;
      if (this.timerId !== null) {
        clearTimeout(this.timerId);
        this.timerId = null;
      }
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibilityChange);
      }
      if (typeof window !== 'undefined') {
        window.removeEventListener('pagehide', onPageHide);
        window.removeEventListener('online', onOnline);
      }
      unsubSettings();
      this.cleanupListeners = null;
    };

    this.cleanupListeners = stop;
    return stop;
  }

  stopLifecycleListeners(): void {
    this.cleanupListeners?.();
  }
}
