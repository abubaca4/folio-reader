import { getLanguagePreference, type LanguagePreference, setLanguagePreference } from '@/i18n';
import { getCloudSyncEngine, setCloudSyncEngine } from './currentEngine';
import { stageBookReplacement } from './bookReplacement';
import { needsRemoteSourceRefresh, probeRemoteFile } from './replacement/remoteVersion';
import { matchesHistoryEdition, readCachedEdition } from './replacement/openedEdition';
import { createHistoryAccountResolver, historyArchiveMember } from './historySource';
import { forgetPdfPassword } from '@/parsers/pdfPassword';
import { getPlatform } from '@/platform';
import type { HeavyComputeAdapter, LocalFileStore } from '@/platform/types';
import {
  clearPersistedSyncCache,
  clearSyncQueue,
  getFolioDB,
  deleteBookState,
  deleteCoverThumbnail,
  deleteSyncQueueItems,
  enqueueSyncItem,
  getBookMetadata,
  getBookState,
  getPersistedProgressIndex,
  getPersistedTombstones,
  getSyncBackendBaseline,
  listBooks,
  listBookStates,
  listSyncQueue,
  putSyncBackendBaseline,
  readPersistedLastSyncAt,
  writePersistedLastSyncAt,
} from '@/storage/db';
import {
  deleteCoverThumbnailForBook,
  resolveCloudSourcePathKey,
  syncUpdatedBookCoverThumbnail,
} from '@/storage/coverThumbnails';
import { CacheManager, removeBookPayload } from '@/storage/cacheManager';
import { type CloudErrorCode, CloudStorageError } from '@/storage/errors';
import { isSameCachedEdition } from '@/storage/replacement/commit';
import {
  parseSourceUri,
  resolveCloudHistorySource,
  type BookSourceProvider,
  type SyncProvider,
} from '@/storage/providers';
import {
  applyRemoteSyncedSettings,
  getSyncedSettingsUpdatedAt,
  loadSyncedSettings,
  mergeMetadataCatalogSourceFlags,
  setSyncedSettingsUpdatedAt,
  subscribeSyncedSettingsDirty,
} from '@/storage/settingsStore';
import type { BookMetadata, BookStateRecord } from '@/types/book';
import type { SyncedReaderSettings } from '@/types/reader';
import { type AssetSyncResult, syncCustomAssetsWithProvider } from './assetSync';
import {
  computeSampledContentHash,
  matchBookIdentity,
  mergeProgressTextEncoding,
  type ProgressIndexEntry,
} from './bookIdentity';
import { mergeBookmarks, resolveStateConflict } from './conflictResolution';
import {
  buildCleanSourceUri,
  buildLocalProgressIndexEntry,
  editLocalHistory,
  type HistorySnapshot,
  extractCleanRemotePath,
  findEditionAnchor,
  isNewerBookEdition,
  getProviderTypeFromSourceId,
  recalculateBookStateAfterReplace,
  sortProgressIndexEntries,
  upsertLocalProgressIndexForBook,
} from './localHistory';

export const PROGRESS_INDEX_PATH = 'progress-index.json.gz';
export const SYNC_SETTINGS_PATH = 'settings.json';
export const DEFAULT_SYNC_INTERVAL_MS = 60_000;

export const QUEUE_TYPE_BOOK_STATE = 'book-state';
export const QUEUE_TYPE_SETTINGS = 'settings';
export const QUEUE_TYPE_PROGRESS_INDEX = 'progress-index';
export const QUEUE_TYPE_CUSTOM_ASSETS = 'custom-assets';

export type DeletionTombstones = Record<string, number>;

export interface RemoteProgressIndexFile {
  entries: ProgressIndexEntry[];
  tombstones?: DeletionTombstones;
}

export interface RemoteSettingsFile {
  updatedAt: number;
  settings: SyncedReaderSettings;
  language?: LanguagePreference;
}

export type SyncOutcome =
  | 'synced'
  | 'noop-clean'
  | 'offline'
  | 'unauthenticated'
  | 'no-provider'
  | 'error';

export interface SyncCycleResult {
  outcome: SyncOutcome;
  lastSyncAt: number | null;
  syncedBooks: number;
  pulledBooks: number;
  conflicts: number;
  /** Cached cloud books whose server copy changed and were re-downloaded this cycle. */
  updatedBooks?: number;
  failedBookUpdates?: number;
  assetWarning?: string;
  error?: string;
  errorCode?: CloudErrorCode;
  errorProvider?: string;
}

export interface SyncConflictEvent {
  pathHash: string;
  bookId: string;
  local: BookStateRecord;
  remote: BookStateRecord;
}

export type RemoteBookUpdateResult =
  | { status: 'updated'; metadata: BookMetadata; state?: BookStateRecord }
  | { status: 'up-to-date' }
  | { status: 'skipped'; reason: string };

export interface SyncUpdatedEvent {
  reason: 'sync-cycle' | 'remote-state' | 'history-removed';
  pulledBooks: number;
  syncedBooks: number;
}

export interface SyncEngineStatus {
  isSyncing: boolean;
  lastSyncAt: number | null;
  pendingCount: number;
  lastOutcome: SyncOutcome;
  lastAssetWarning?: string;
  lastError?: string;
  lastErrorCode?: CloudErrorCode;
  lastErrorProvider?: string;
}

export type SyncBackendSwitchStrategy =
  | 'upload-local'
  | 'start-empty'
  | 'merge'
  | 'use-local'
  | 'use-cloud'
  | 'merge-upload'
  | 'load-remote-only';

export interface SyncBackendProbeResult {
  backendId: string;
  hasRemoteData: boolean;
  remoteEntryCount: number;
  remoteSettings: RemoteSettingsFile | null;
  remoteBundle: { entries: ProgressIndexEntry[]; tombstones: DeletionTombstones };
}

export interface CloudSyncEngineOptions {
  getSyncProvider: () => SyncProvider | null;
  getActiveSyncSourceId?: () => string | null;
  getBookSourceProviders?: () => BookSourceProvider[];
  fileStore?: LocalFileStore;
  compute?: HeavyComputeAdapter;
  reparseBook?: (meta: BookMetadata) => Promise<BookMetadata>;
  isOnline?: () => boolean;
  now?: () => number;
  syncIntervalMs?: number;
  onStatusChange?: (status: SyncEngineStatus) => void;
  onRemoteStateAdopted?: (state: BookStateRecord, previous?: BookStateRecord) => void;
  onBookConflict?: (conflict: SyncConflictEvent) => void;
  onRemoteBookUpdated?: (meta: BookMetadata, state?: BookStateRecord) => void;
  onSyncUpdated?: (event: SyncUpdatedEvent) => void;
  /** Called after remote synced settings are applied (e.g. to propagate per-source catalog flags to connections). */
  onSyncedSettingsApplied?: (settings: SyncedReaderSettings) => void;
}

const SYNC_CACHE_PROGRESS_KEY = '__sync_cache_progress-index.json.gz';

function entryToBookStateRecord(pathHash: string, entry: ProgressIndexEntry): BookStateRecord {
  return {
    pathHash,
    updatedAt: entry.stateUpdatedAt ?? entry.t,
    percent: entry.p,
    anchor: entry.anchor,
    bookmarks: entry.bookmarks,
    bookmarkTombstones: entry.bookmarkTombstones,
    syncBookId: entry.bookId,
    perBookOverrides: entry.perBookOverrides,
  };
}

function parseProgressIndexPayload(
  parsed:
    | ProgressIndexEntry[]
    | { entries?: ProgressIndexEntry[]; tombstones?: unknown }
    | null
    | undefined
): { entries: ProgressIndexEntry[]; tombstones: DeletionTombstones } {
  if (!parsed) return { entries: [], tombstones: {} };
  if (Array.isArray(parsed)) return { entries: sortProgressIndexEntries(parsed), tombstones: {} };
  const entries = Array.isArray(parsed.entries) ? sortProgressIndexEntries(parsed.entries) : [];
  const tombstones: DeletionTombstones = {};
  if (
    parsed.tombstones &&
    typeof parsed.tombstones === 'object' &&
    !Array.isArray(parsed.tombstones)
  ) {
    for (const [k, v] of Object.entries(parsed.tombstones as Record<string, unknown>)) {
      if (typeof v === 'number' && Number.isFinite(v) && v > 0) {
        tombstones[k] = v;
      }
    }
  }
  return { entries, tombstones };
}

function mergeTombstones(
  local: DeletionTombstones,
  remote: DeletionTombstones
): DeletionTombstones {
  const out: DeletionTombstones = { ...local };
  for (const [bookId, ts] of Object.entries(remote)) {
    if (typeof ts === 'number' && Number.isFinite(ts) && ts > 0) {
      out[bookId] = Math.max(out[bookId] ?? 0, ts);
    }
  }
  return out;
}

function areTombstonesEqual(a: DeletionTombstones, b: DeletionTombstones): boolean {
  const aKeys = Object.keys(a);
  const bKeys = Object.keys(b);
  if (aKeys.length !== bKeys.length) return false;
  for (const k of aKeys) {
    if (a[k] !== b[k]) return false;
  }
  return true;
}

function isNetworkOrOfflineError(err: unknown): boolean {
  if (err instanceof CloudStorageError) return err.code === 'NETWORK_ERROR';
  if (err instanceof TypeError) return true;
  if (err instanceof Error) {
    const msg = err.message.toLowerCase();
    return (
      msg.includes('network') ||
      msg.includes('failed to fetch') ||
      msg.includes('offline') ||
      msg.includes('timeout') ||
      msg.includes('aborted')
    );
  }
  return false;
}

async function encodeJsonGzip(value: unknown, compute: HeavyComputeAdapter): Promise<Uint8Array> {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  return compute.gzipCompress(bytes);
}

async function decodeJsonGzip<T>(raw: Uint8Array, compute: HeavyComputeAdapter): Promise<T> {
  const decompressed = await compute.gzipDecompress(raw);
  const text = new TextDecoder().decode(decompressed);
  return JSON.parse(text) as T;
}

function encodeJsonUtf8(value: unknown): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(value));
}

function decodeJsonUtf8<T>(raw: Uint8Array): T {
  return JSON.parse(new TextDecoder().decode(raw)) as T;
}

function supportsVersionedWrites(provider: SyncProvider): boolean {
  if (Boolean(provider.readVersionedSyncFile) !== Boolean(provider.writeVersionedSyncFile)) {
    throw new CloudStorageError({
      code: 'CONFLICT',
      providerType: provider.providerType,
      message: 'Incomplete conditional write support',
    });
  }
  return Boolean(provider.writeVersionedSyncFile);
}

function mergeProgressEntry(
  base: ProgressIndexEntry,
  incoming: ProgressIndexEntry,
  ancestor?: ProgressIndexEntry | number
): ProgressIndexEntry {
  const local = entryToBookStateRecord('', base);
  const remote = entryToBookStateRecord('', incoming);
  const takeRemote =
    resolveStateConflict(
      typeof ancestor === 'object' ? entryToBookStateRecord('', ancestor) : ancestor,
      local,
      remote,
      !base.contentHash || !incoming.contentHash || base.contentHash === incoming.contentHash
    ).outcome === 'remote-silent';
  const winner = takeRemote ? incoming : base;
  const loser = takeRemote ? base : incoming;
  const mergedHashes =
    base.providerHashes || incoming.providerHashes
      ? { ...loser.providerHashes, ...winner.providerHashes }
      : undefined;
  return {
    ...loser,
    ...winner,
    contentHash: winner.contentHash || loser.contentHash,
    sourceUri: winner.sourceUri ?? loser.sourceUri,
    sourceId: winner.sourceId ?? loser.sourceId,
    providerHashes: mergedHashes,
    format: winner.format ?? loser.format,
    archiveInnerPath: winner.archiveInnerPath ?? loser.archiveInnerPath,
    title: winner.title ?? loser.title,
    author: winner.author ?? loser.author,
    t: Math.max(base.t, incoming.t),
    stateUpdatedAt: winner.stateUpdatedAt ?? winner.t,
    anchor: winner.anchor,
    ...mergeBookmarks(base, incoming),
    ...mergeProgressTextEncoding(winner, loser),
    perBookOverrides: winner.perBookOverrides ?? loser.perBookOverrides,
  };
}

export class CloudSyncEngine {
  private readonly getSyncProvider: () => SyncProvider | null;
  private readonly getActiveSyncSourceId?: () => string | null;
  private readonly getBookSourceProviders?: () => BookSourceProvider[];
  private readonly fileStoreOverride?: LocalFileStore;
  private readonly computeOverride?: HeavyComputeAdapter;
  private readonly reparseBookOverride?: (meta: BookMetadata) => Promise<BookMetadata>;
  private readonly isOnline: () => boolean;
  private readonly now: () => number;
  private readonly syncIntervalMs: number;

  private readonly onStatusChange?: (status: SyncEngineStatus) => void;
  private readonly onRemoteStateAdopted?: (
    state: BookStateRecord,
    previous?: BookStateRecord
  ) => void;
  private readonly onRemoteBookUpdated?: (meta: BookMetadata, state?: BookStateRecord) => void;
  private readonly onSyncUpdatedCallback?: (event: SyncUpdatedEvent) => void;
  private readonly onSyncedSettingsApplied?: (settings: SyncedReaderSettings) => void;

  private readonly eventSubscribers = new Set<{
    onStatusChange?: (status: SyncEngineStatus) => void;
    onRemoteStateAdopted?: (state: BookStateRecord, previous?: BookStateRecord) => void;
    onBookConflict?: (conflict: SyncConflictEvent) => void;
    onRemoteBookUpdated?: (meta: BookMetadata, state?: BookStateRecord) => void;
    onSyncUpdated?: (event: SyncUpdatedEvent) => void;
  }>();

  private readonly sessionBaseMap = new Map<string, number>();
  private activeSyncPromise: Promise<SyncCycleResult> | null = null;
  private openedBookPull: Promise<SyncCycleResult> | null = null;
  private readonly remoteBookUpdateInFlight = new Map<string, Promise<RemoteBookUpdateResult>>();
  private lastBackgroundPullAt = 0;
  private timerId: ReturnType<typeof setTimeout> | null = null;
  private periodicSyncActive = false;
  private lastThrottledFlushAt = 0;
  private cleanupListeners: (() => void) | null = null;
  private cachedProgressIndex: ProgressIndexEntry[] | null = null;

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
    this.reparseBookOverride = options.reparseBook;
    this.isOnline =
      options.isOnline ??
      (() =>
        typeof navigator !== 'undefined' && typeof navigator.onLine === 'boolean'
          ? navigator.onLine
          : true);
    this.now = options.now ?? (() => Date.now());
    this.syncIntervalMs = options.syncIntervalMs ?? DEFAULT_SYNC_INTERVAL_MS;
    this.onStatusChange = options.onStatusChange;
    this.onRemoteStateAdopted = options.onRemoteStateAdopted;
    this.onRemoteBookUpdated = options.onRemoteBookUpdated;
    this.onSyncUpdatedCallback = options.onSyncUpdated;
    this.onSyncedSettingsApplied = options.onSyncedSettingsApplied;
    const initialProvider = this.getSyncProvider();
    this.status.lastSyncAt = readPersistedLastSyncAt(this.resolveBackendKey(initialProvider));
  }

  private resolveBackendKey(
    provider: SyncProvider | null,
    explicitBackendId?: string
  ): string | null {
    if (explicitBackendId?.trim()) return explicitBackendId.trim();
    if (provider?.sourceId?.trim()) return provider.sourceId.trim();
    const fromOpt = this.getActiveSyncSourceId?.()?.trim();
    if (fromOpt) return fromOpt;
    if (!provider) return null;
    return `${provider.providerType}:${provider.displayName}`;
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
    return this.cachedProgressIndex ?? [];
  }

  recordSessionBaseUpdatedAt(pathHash: string, updatedAt: number): void {
    this.sessionBaseMap.set(pathHash, updatedAt);
  }

  getSessionBaseUpdatedAt(pathHash: string): number {
    return this.sessionBaseMap.get(pathHash) ?? 0;
  }

  subscribeEvents(handlers: {
    onStatusChange?: (status: SyncEngineStatus) => void;
    onRemoteStateAdopted?: (state: BookStateRecord, previous?: BookStateRecord) => void;
    onBookConflict?: (conflict: SyncConflictEvent) => void;
    onRemoteBookUpdated?: (meta: BookMetadata, state?: BookStateRecord) => void;
    onSyncUpdated?: (event: SyncUpdatedEvent) => void;
  }): () => void {
    this.eventSubscribers.add(handlers);
    return () => {
      this.eventSubscribers.delete(handlers);
    };
  }

  onSyncUpdated(listener: (event: SyncUpdatedEvent) => void): () => void {
    return this.subscribeEvents({ onSyncUpdated: listener });
  }

  private emitSyncUpdated(event: SyncUpdatedEvent): void {
    this.onSyncUpdatedCallback?.(event);
    for (const sub of this.eventSubscribers) {
      sub.onSyncUpdated?.(event);
    }
    for (const listener of globalSyncUpdatedListeners) {
      listener(event);
    }
  }

  private updateStatus(patch: Partial<SyncEngineStatus>): void {
    this.status = { ...this.status, ...patch };
    const snap = { ...this.status };
    this.onStatusChange?.(snap);
    for (const sub of this.eventSubscribers) {
      sub.onStatusChange?.(snap);
    }
  }

  private emitRemoteStateAdopted(state: BookStateRecord, previous?: BookStateRecord): void {
    this.onRemoteStateAdopted?.(state, previous);
    for (const sub of this.eventSubscribers) {
      sub.onRemoteStateAdopted?.(state, previous);
    }
  }

  private emitRemoteBookUpdated(meta: BookMetadata, state?: BookStateRecord): void {
    this.onRemoteBookUpdated?.(meta, state);
    for (const sub of this.eventSubscribers) {
      sub.onRemoteBookUpdated?.(meta, state);
    }
  }

  /**
   * Queue a local book's reading state for cloud upload. Persisted safely in IndexedDB
   * so offline edits flush automatically when connectivity returns.
   */
  async markBookStateDirty(pathHash: string): Promise<void> {
    await enqueueSyncItem({
      type: QUEUE_TYPE_BOOK_STATE,
      pathHash,
      createdAt: this.now(),
    });
    const queue = await listSyncQueue();
    this.updateStatus({ pendingCount: queue.length });
  }

  async markSettingsDirty(): Promise<void> {
    await enqueueSyncItem({
      type: QUEUE_TYPE_SETTINGS,
      createdAt: this.now(),
    });
    const queue = await listSyncQueue();
    this.updateStatus({ pendingCount: queue.length });
  }

  async markProgressIndexDirty(): Promise<void> {
    await enqueueSyncItem({
      type: QUEUE_TYPE_PROGRESS_INDEX,
      createdAt: this.now(),
    });
    const queue = await listSyncQueue();
    this.updateStatus({ pendingCount: queue.length });
  }

  async markAssetsDirty(): Promise<void> {
    await enqueueSyncItem({
      type: QUEUE_TYPE_CUSTOM_ASSETS,
      createdAt: this.now(),
    });
    const queue = await listSyncQueue();
    this.updateStatus({ pendingCount: queue.length });
  }

  async resolveBookSyncIdentity(
    meta: BookMetadata,
    remoteIndex: readonly ProgressIndexEntry[]
  ): Promise<{ bookId: string; contentHash: string; updatedMeta: BookMetadata }> {
    let contentHash = meta.contentHash ?? '';
    if (!contentHash && meta.opfsKey) {
      try {
        const blob = await this.fileStore.getFile(meta.opfsKey);
        if (blob) {
          contentHash = await computeSampledContentHash(blob);
        }
      } catch {
        // Fallback to pathHash below if OPFS blob is unavailable.
      }
    }

    const providerType = getProviderTypeFromSourceId(meta.sourceId);
    const sourceUri = buildCleanSourceUri(meta);

    let bookId = meta.syncBookId;
    if (remoteIndex.length > 0) {
      const matched = matchBookIdentity(remoteIndex, {
        contentHash: contentHash || undefined,
        providerHash: meta.providerHash,
        providerHashKey: meta.sourceId ?? providerType,
        pathOrUri: sourceUri,
        fileName: meta.fileName,
        archiveInnerPath: meta.archiveInnerPath,
        title: meta.title,
        author: meta.authors[0],
      });
      if (matched && contentHash && matched.tier === 'contentHash') {
        // Adopt the newest same-hash entry even when a pathHash-derived
        // syncBookId was assigned before the hash became known.
        bookId = matched.entry.bookId;
      } else if (!bookId && matched) {
        bookId = matched.entry.bookId;
      }
    }

    if (!bookId) {
      const base = contentHash || meta.pathHash;
      bookId = `bk_${base.slice(0, 24)}`;
    }

    if (
      meta.syncBookId !== bookId ||
      (contentHash && meta.contentHash !== contentHash) ||
      meta.sourceUri !== sourceUri
    ) {
      // Re-read latest metadata before writing so concurrent user mutations (e.g. pinning or deletion)
      // that happened while background sync was awaiting I/O are never clobbered or resurrected.
      const tx = (await getFolioDB()).transaction('books', 'readwrite');
      const latestMeta = await tx.store.get(meta.pathHash);
      if (!isSameCachedEdition(meta, latestMeta)) {
        return { bookId, contentHash, updatedMeta: meta };
      }
      if (latestMeta.format === 'txt' && latestMeta.contentHash)
        contentHash = latestMeta.contentHash;
      const updatedMeta: BookMetadata = {
        ...latestMeta,
        // Respect a syncBookId changed concurrently after our snapshot, but
        // adopt the resolved bookId (e.g. tier-1 hash winner) over the snapshot's.
        syncBookId:
          latestMeta.syncBookId && latestMeta.syncBookId !== meta.syncBookId
            ? latestMeta.syncBookId
            : bookId,
        contentHash: contentHash || latestMeta.contentHash,
        sourceUri: buildCleanSourceUri(latestMeta),
      };
      await tx.store.put(updatedMeta);
      await tx.done;
      return { bookId: updatedMeta.syncBookId!, contentHash, updatedMeta };
    }

    return { bookId, contentHash, updatedMeta: meta };
  }

  private async readLocalCacheBytes(key: string): Promise<Uint8Array | null> {
    try {
      const blob = await this.fileStore.getFile(key);
      if (!blob) return null;
      return new Uint8Array(await blob.arrayBuffer());
    } catch {
      return null;
    }
  }

  private async writeLocalCacheBytes(key: string, bytes: Uint8Array): Promise<void> {
    try {
      await this.fileStore.writeBytes(key, bytes);
    } catch {
      // Best-effort local sync cache persistence.
    }
  }

  private async recordHistoryDeletions(ids: Set<string>, at: number) {
    const snapshot = await editLocalHistory(({ entries, tombstones }) => {
      for (const id of ids) tombstones[id] = Math.max(at, tombstones[id] ?? 0);
      return { entries: entries.filter((e) => !ids.has(e.bookId)), tombstones };
    });
    this.cachedProgressIndex = snapshot.entries;
    await this.persistLocalSnapshotBackup(snapshot.entries, snapshot.tombstones);
  }

  private async restoreHistory(snapshot: HistorySnapshot) {
    const restored = await this.commitHistory({ entries: [], tombstones: {} }, snapshot);
    return restored.entries;
  }

  async readRemoteProgressIndexBundle(
    provider: SyncProvider
  ): Promise<{ entries: ProgressIndexEntry[]; tombstones: DeletionTombstones }> {
    return this.decodeRemoteHistory(await provider.readSyncFile(PROGRESS_INDEX_PATH));
  }

  private async decodeRemoteHistory(raw: Uint8Array | null): Promise<HistorySnapshot> {
    if (!raw) {
      return { entries: [], tombstones: {} };
    }
    const parsed = await decodeJsonGzip<
      ProgressIndexEntry[] | { entries?: ProgressIndexEntry[]; tombstones?: unknown }
    >(raw, this.compute);
    return parseProgressIndexPayload(parsed);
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
    const sorted = sortProgressIndexEntries(entries);
    const resolvedTombstones = tombstones ?? (await getPersistedTombstones());
    const hasTombstones = Object.keys(resolvedTombstones).length > 0;
    const payload: ProgressIndexEntry[] | RemoteProgressIndexFile = hasTombstones
      ? { entries: sorted, tombstones: resolvedTombstones }
      : sorted;
    const compressed = await encodeJsonGzip(payload, this.compute);
    const versioned = supportsVersionedWrites(provider);
    if (initializeEmpty) {
      if (!versioned) {
        if (!provider.createSyncFile)
          throw new CloudStorageError({
            code: 'CONFLICT',
            providerType: provider.providerType,
            message: 'Initializing history requires conditional writes',
          });
        await provider.createSyncFile(PROGRESS_INDEX_PATH, compressed, 'application/gzip');
        return;
      }
      const { data, version } = await provider.readVersionedSyncFile!(PROGRESS_INDEX_PATH);
      if ((data === null) !== (version === null)) {
        throw new CloudStorageError({ code: 'CONFLICT', providerType: provider.providerType });
      }
      if (data) {
        const history = parseProgressIndexPayload(
          await decodeJsonGzip<RemoteProgressIndexFile | ProgressIndexEntry[]>(data, this.compute)
        );
        if (history.entries.length || Object.keys(history.tombstones).length) {
          throw new CloudStorageError({ code: 'CONFLICT', providerType: provider.providerType });
        }
      }
      await provider.writeVersionedSyncFile!(
        PROGRESS_INDEX_PATH,
        compressed,
        version,
        'application/gzip'
      );
    } else {
      await provider.writeSyncFile(PROGRESS_INDEX_PATH, compressed, 'application/gzip');
    }
  }

  /** Apply an acknowledged snapshot without rolling back edits made during network I/O. */
  private async commitHistory(before: HistorySnapshot, acknowledged: HistorySnapshot) {
    const initial = new Map(before.entries.map((e) => [e.bookId, e]));
    const committed = await editLocalHistory((current) => {
      const entries = new Map(acknowledged.entries.map((e) => [e.bookId, e]));
      const tombstones = { ...acknowledged.tombstones };
      for (const id of new Set([
        ...Object.keys(before.tombstones),
        ...Object.keys(current.tombstones),
      ])) {
        if (before.tombstones[id] === current.tombstones[id]) continue;
        if (current.tombstones[id] === undefined) delete tombstones[id];
        else tombstones[id] = Math.max(current.tombstones[id]!, tombstones[id] ?? 0);
      }
      for (const entry of current.entries) {
        const beforeEdit = initial.get(entry.bookId);
        if (JSON.stringify(beforeEdit) !== JSON.stringify(entry)) {
          const ack = entries.get(entry.bookId);
          entries.set(
            entry.bookId,
            ack && beforeEdit
              ? mergeProgressEntry(entry, ack, beforeEdit)
              : ack
                ? {
                    ...entry,
                    ...mergeBookmarks(ack, entry),
                    ...mergeProgressTextEncoding(entry, ack),
                  }
                : entry
          );
        }
        initial.delete(entry.bookId);
      }
      for (const id of initial.keys()) entries.delete(id);
      for (const [id, at] of Object.entries(tombstones)) {
        if ((entries.get(id)?.t ?? 0) <= at) entries.delete(id);
        else delete tombstones[id];
      }
      return { entries: sortProgressIndexEntries([...entries.values()]), tombstones };
    });
    this.cachedProgressIndex = committed.entries;
    await this.persistLocalSnapshotBackup(committed.entries, committed.tombstones);
    return committed;
  }

  private async mergeHistory(
    provider: SyncProvider,
    baseline: ProgressIndexEntry[],
    useSession: boolean,
    openedBook?: { pathHash: string; baseUpdatedAt: number }
  ) {
    const [entries, tombstones, books, states] = await Promise.all([
      getPersistedProgressIndex(),
      getPersistedTombstones(),
      listBooks(),
      listBookStates(),
    ]);
    const local = new Map(entries.map((e) => [e.bookId, e]));
    const ancestors = new Map(baseline.map((e) => [e.bookId, e]));
    const stateByPath = new Map(states.map((s) => [s.pathHash, s]));
    const paths = new Map<string, { id: string; meta: BookMetadata }>();
    const sessionBases = new Map<string, number>();
    const placeholders = new Set<string>();
    // Identity lookup may involve file I/O. Do it before acquiring the revision for the upload.
    const lookup = books.some((b) => !b.syncBookId)
      ? await this.readRemoteProgressIndex(provider)
      : [];
    for (const book of books) {
      const state = stateByPath.get(book.pathHash);
      if (book.cachedWithoutReading || (!state && !book.lastOpenedAt)) {
        // A never-opened offline pin is not history, but can still own a deleted payload.
        paths.set(book.pathHash, {
          id: book.syncBookId ?? `bk_${(book.contentHash || book.pathHash).slice(0, 24)}`,
          meta: book,
        });
        continue;
      }
      const { bookId, contentHash, updatedMeta } = await this.resolveBookSyncIdentity(book, lookup);
      paths.set(book.pathHash, { id: bookId, meta: updatedMeta });
      const existing = local.get(bookId);
      if (state) placeholders.delete(bookId);
      else if (!existing || (existing.stateUpdatedAt === 0 && !existing.p && !existing.anchor))
        placeholders.add(bookId);
      const built = this.buildProgressIndexEntry(
        updatedMeta,
        state ?? (existing && entryToBookStateRecord(book.pathHash, existing)),
        bookId,
        contentHash
      );
      local.set(bookId, existing ? mergeProgressEntry(built, existing) : built);
      if (useSession) {
        const base =
          this.sessionBaseMap.get(book.pathHash) ??
          (openedBook?.pathHash === book.pathHash ? openedBook.baseUpdatedAt : undefined);
        if (base !== undefined && base > 0) sessionBases.set(bookId, base);
      }
    }

    for (let attempt = 1; ; attempt++) {
      const versioned = supportsVersionedWrites(provider);
      const { data, version } = versioned
        ? await provider.readVersionedSyncFile!(PROGRESS_INDEX_PATH)
        : { data: await provider.readSyncFile(PROGRESS_INDEX_PATH), version: null };
      if (versioned && (data === null) !== (version === null)) {
        throw new CloudStorageError({ code: 'CONFLICT', providerType: provider.providerType });
      }
      const remote = parseProgressIndexPayload(
        data
          ? await decodeJsonGzip<RemoteProgressIndexFile | ProgressIndexEntry[]>(data, this.compute)
          : null
      );
      const mergedTombstones = mergeTombstones(tombstones, remote.tombstones);
      const merged = new Map(remote.entries.map((e) => [e.bookId, e]));
      const pushed = new Set<string>();
      for (const [id, entry] of local) {
        if (entry.t <= (mergedTombstones[id] ?? -1)) continue;
        const other = merged.get(id);
        let next = entry;
        if (other && other.t > (mergedTombstones[id] ?? -1)) {
          // Opening a cached book with no saved state is not a rewind to zero.
          next = placeholders.has(id)
            ? {
                ...other,
                t: Math.max(entry.t, other.t),
                stateUpdatedAt: other.stateUpdatedAt ?? other.t,
                ...mergeProgressTextEncoding(other, entry),
              }
            : mergeProgressEntry(entry, other, ancestors.get(id) ?? sessionBases.get(id));
        }
        merged.set(id, next);
        if (JSON.stringify(next) !== JSON.stringify(other)) pushed.add(id);
      }
      for (const [id, ts] of Object.entries(mergedTombstones)) {
        if ((merged.get(id)?.t ?? 0) <= ts) merged.delete(id);
        else delete mergedTombstones[id];
      }
      const sortedIndex = sortProgressIndexEntries([...merged.values()]);
      const indexChanged =
        JSON.stringify(sortedIndex) !== JSON.stringify(remote.entries) ||
        !areTombstonesEqual(remote.tombstones, mergedTombstones);
      if (indexChanged) {
        const payload = Object.keys(mergedTombstones).length
          ? { entries: sortedIndex, tombstones: mergedTombstones }
          : sortedIndex;
        const bytes = await encodeJsonGzip(payload, this.compute);
        try {
          if (versioned)
            await provider.writeVersionedSyncFile!(
              PROGRESS_INDEX_PATH,
              bytes,
              version,
              'application/gzip'
            );
          else await provider.writeSyncFile(PROGRESS_INDEX_PATH, bytes, 'application/gzip');
        } catch (error) {
          if (
            versioned &&
            attempt < 3 &&
            error instanceof CloudStorageError &&
            error.code === 'CONFLICT'
          )
            continue;
          throw error;
        }
      }

      const committed = await this.commitHistory(
        { entries, tombstones },
        { entries: sortedIndex, tombstones: mergedTombstones }
      );
      const remoteIds = new Set(remote.entries.map((e) => e.bookId));
      const pulledBookIds = new Set(
        remote.entries
          .filter((e) => !local.has(e.bookId) && merged.has(e.bookId))
          .map((e) => e.bookId)
      );
      for (const [path, { id, meta }] of paths) {
        const entry = merged.get(id);
        const previous = stateByPath.get(path);
        const ack = entry && entryToBookStateRecord(path, entry);
        if (ack && entry?.contentHash && entry.contentHash !== meta.contentHash) {
          ack.positionContentHash = entry.contentHash;
        }
        const ts = committed.tombstones[id];
        if (ack && ts === undefined) {
          this.recordSessionBaseUpdatedAt(path, ack.updatedAt);
          if (JSON.stringify(previous) === JSON.stringify(ack)) continue;
        }
        const db = await getFolioDB();
        const tx = db.transaction(['states', 'books'], 'readwrite');
        const current = await tx.objectStore('states').get(path);
        const latest = await tx.objectStore('books').get(path);
        if (!matchesHistoryEdition(meta, latest)) continue;
        if (!ack || ts !== undefined) {
          if (ts !== undefined && Math.max(latest.lastOpenedAt, current?.updatedAt ?? 0) <= ts) {
            await tx.objectStore('states').delete(path);
            await tx.done;
            forgetPdfPassword(path);
            await removeBookPayload(path, this.fileStore);
            await deleteCoverThumbnailForBook({
              bookId: id,
              pathHash: path,
              sourcePathKey: resolveCloudSourcePathKey(latest),
            });
          }
          continue;
        }

        if (previous && !current) continue;
        let next = ack;
        if (current && JSON.stringify(current) !== JSON.stringify(previous)) {
          // A bookmark-only edit in flight must not turn the old position into a rewind.
          next = previous
            ? resolveStateConflict(
                previous,
                current,
                ack,
                !entry?.contentHash || !meta.contentHash || entry.contentHash === meta.contentHash
              ).winner
            : { ...current, ...mergeBookmarks(current, ack) };
        }
        if (JSON.stringify(current) !== JSON.stringify(next)) {
          await tx.objectStore('states').put(next);
          await tx.done;
          this.emitRemoteStateAdopted(next, current);
          if (remoteIds.has(id)) pulledBookIds.add(id);
        }
      }
      for (const id of Object.keys(committed.tombstones)) {
        const entry = local.get(id);
        if (entry)
          await deleteCoverThumbnailForBook({
            bookId: id,
            sourcePathKey: resolveCloudSourcePathKey(entry),
          });
      }
      return {
        sortedIndex,
        mergedTombstones,
        syncedBooks: pushed.size,
        pulledBookIds,
        indexChanged,
        previousStates: stateByPath,
        remoteEntries: remote.entries,
      };
    }
  }

  private async persistLocalSnapshotBackup(
    entries: ProgressIndexEntry[],
    tombstones: DeletionTombstones
  ): Promise<void> {
    const payload: ProgressIndexEntry[] | RemoteProgressIndexFile =
      Object.keys(tombstones).length > 0 ? { entries, tombstones } : entries;
    const compressed = await encodeJsonGzip(payload, this.compute);
    await this.writeLocalCacheBytes(SYNC_CACHE_PROGRESS_KEY, compressed);
  }

  async getCachedOrLoadProgressIndex(): Promise<ProgressIndexEntry[]> {
    try {
      const row = await (await getFolioDB()).get('syncCache', 'progressIndex');
      if (Array.isArray(row?.value)) {
        const sorted = sortProgressIndexEntries(row.value as ProgressIndexEntry[]);
        this.cachedProgressIndex = sorted;
        return sorted;
      }
    } catch {
      // Fall back to OPFS/IDB byte cache if IndexedDB syncCache is unavailable.
    }
    const cachedRaw = await this.readLocalCacheBytes(SYNC_CACHE_PROGRESS_KEY);
    if (cachedRaw) {
      try {
        const parsed = await decodeJsonGzip<
          ProgressIndexEntry[] | { entries?: ProgressIndexEntry[]; tombstones?: unknown }
        >(cachedRaw, this.compute);
        const snapshot = parseProgressIndexPayload(parsed);
        return await this.restoreHistory(snapshot).catch(() => snapshot.entries);
      } catch {
        // Ignore corrupt local sync cache and fall back to remote.
      }
    }
    const provider = this.getSyncProvider();
    if (provider && this.isOnline() && (await provider.isAuthenticated().catch(() => false))) {
      try {
        const remote = await this.readRemoteProgressIndexBundle(provider);
        return await this.restoreHistory(remote);
      } catch {
        return [];
      }
    }
    return [];
  }

  private buildProgressIndexEntry(
    meta: BookMetadata,
    state: BookStateRecord | undefined,
    bookId: string,
    contentHash: string
  ): ProgressIndexEntry {
    return buildLocalProgressIndexEntry(meta, state, bookId, contentHash);
  }

  private async syncSettingsWithProvider(
    provider: SyncProvider,
    localSettingsDirty: boolean,
    mode: 'merge' | 'push-only' | 'pull-only' = 'merge'
  ): Promise<number> {
    if (mode === 'push-only') {
      const localUpdatedAt = getSyncedSettingsUpdatedAt();
      const effectiveUpdatedAt = localUpdatedAt > 0 ? localUpdatedAt : this.now();
      const payload: RemoteSettingsFile = {
        updatedAt: effectiveUpdatedAt,
        settings: loadSyncedSettings(),
        language: getLanguagePreference(),
      };
      await provider.writeSyncFile(SYNC_SETTINGS_PATH, encodeJsonUtf8(payload), 'application/json');
      setSyncedSettingsUpdatedAt(effectiveUpdatedAt);
      return effectiveUpdatedAt;
    }

    const remoteRaw = await provider.readSyncFile(SYNC_SETTINGS_PATH);
    const remoteFile = remoteRaw ? decodeJsonUtf8<RemoteSettingsFile>(remoteRaw) : null;
    const localUpdatedAt = getSyncedSettingsUpdatedAt();

    if (mode === 'pull-only') {
      if (remoteFile) {
        const effectiveRemoteTs = remoteFile.updatedAt > 0 ? remoteFile.updatedAt : this.now();
        applyRemoteSyncedSettings(remoteFile.settings, effectiveRemoteTs);
        this.onSyncedSettingsApplied?.(loadSyncedSettings());
        if (
          remoteFile.language === 'auto' ||
          remoteFile.language === 'en' ||
          remoteFile.language === 'ru'
        ) {
          setLanguagePreference(remoteFile.language);
        }
        return effectiveRemoteTs;
      }
      return localUpdatedAt;
    }

    const shouldPush =
      !remoteFile ||
      (localSettingsDirty && localUpdatedAt >= remoteFile.updatedAt) ||
      localUpdatedAt > remoteFile.updatedAt;

    const localFlags = loadSyncedSettings().metadataCatalogSources;
    const remoteFlags = remoteFile?.settings?.metadataCatalogSources;
    const flags = mergeMetadataCatalogSourceFlags(localFlags, remoteFlags);
    const flagsDiffer = (current: typeof localFlags) =>
      Object.entries(flags).some(([key, flag]) => {
        const existing = current?.[key];
        return existing?.updatedAt !== flag.updatedAt || existing?.enabled !== flag.enabled;
      });

    const shouldPull = remoteFile && remoteFile.updatedAt > localUpdatedAt;
    if (shouldPull) {
      applyRemoteSyncedSettings(remoteFile.settings, remoteFile.updatedAt);
      this.onSyncedSettingsApplied?.(loadSyncedSettings());
      if (
        remoteFile.language === 'auto' ||
        remoteFile.language === 'en' ||
        remoteFile.language === 'ru'
      ) {
        setLanguagePreference(remoteFile.language);
      }
    } else if (flagsDiffer(localFlags)) {
      applyRemoteSyncedSettings({ metadataCatalogSources: flags });
      this.onSyncedSettingsApplied?.(loadSyncedSettings());
    }

    const settingsUpdatedAt = shouldPull ? remoteFile.updatedAt : localUpdatedAt;
    if (shouldPush) {
      const effectiveUpdatedAt = settingsUpdatedAt > 0 ? settingsUpdatedAt : this.now();
      const payload: RemoteSettingsFile = {
        updatedAt: effectiveUpdatedAt,
        settings: loadSyncedSettings(),
        language: getLanguagePreference(),
      };
      await provider.writeSyncFile(SYNC_SETTINGS_PATH, encodeJsonUtf8(payload), 'application/json');
      if (getSyncedSettingsUpdatedAt() === settingsUpdatedAt) {
        setSyncedSettingsUpdatedAt(effectiveUpdatedAt);
      }
      return effectiveUpdatedAt;
    }
    if (remoteFile && flagsDiffer(remoteFlags)) {
      const payload: RemoteSettingsFile = {
        ...remoteFile,
        settings: { ...remoteFile.settings, metadataCatalogSources: flags },
      };
      await provider.writeSyncFile(SYNC_SETTINGS_PATH, encodeJsonUtf8(payload), 'application/json');
    }
    return settingsUpdatedAt;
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
    if (!this.getSyncProvider()) return { outcome: 'skipped' };
    if (this.activeSyncPromise) await this.activeSyncPromise;
    await this.markBookStateDirty(meta.pathHash);
    if (!this.isOnline()) return { outcome: 'skipped' };

    // Opening a book reconciles progress, not settings, fonts or textures. Serialize it
    // with regular cycles so an older pull cannot apply after a successful upload.
    while (this.activeSyncPromise) await this.activeSyncPromise;
    const run = this.runSyncCycle({
      forcePull: true,
      openedBook: {
        pathHash: meta.pathHash,
        baseUpdatedAt: sessionBaseUpdatedAt,
      },
    });
    this.activeSyncPromise = this.openedBookPull = run;
    let result: SyncCycleResult;
    try {
      result = await run;
    } finally {
      this.activeSyncPromise = this.openedBookPull = null;
    }
    if (result.outcome !== 'synced') return { outcome: 'skipped' };
    const state = await getBookState(meta.pathHash);
    return state ? { outcome: 'remote-adopted', state } : { outcome: 'up-to-date' };
  }

  /**
   * Flushes pending dirty items in IndexedDB `syncQueue` AND pulls latest remote index/settings.
   * Silently no-ops while offline or unauthenticated without losing dirty queue items.
   */
  async syncNow(options?: { forcePull?: boolean; fullPush?: boolean }): Promise<SyncCycleResult> {
    while (this.openedBookPull) await this.openedBookPull;
    if (this.activeSyncPromise) {
      return this.activeSyncPromise;
    }
    this.activeSyncPromise = this.runSyncCycle(options);
    try {
      return await this.activeSyncPromise;
    } finally {
      this.activeSyncPromise = null;
      // Any completed (forced/manual or flushed) cycle postpones the next
      // periodic background sync by a full interval instead of letting the
      // fixed schedule fire right after it.
      this.lastThrottledFlushAt = this.now();
      this.schedulePeriodicSync();
    }
  }

  async flushIfDirty(): Promise<SyncCycleResult> {
    const queue = await listSyncQueue();
    if (queue.length === 0) {
      return {
        outcome: 'noop-clean',
        lastSyncAt: this.status.lastSyncAt,
        syncedBooks: 0,
        pulledBooks: 0,
        conflicts: 0,
      };
    }
    return this.syncNow();
  }

  /**
   * Throttled flush for high-frequency triggers (e.g. chapter changes):
   * syncs at most once per `minIntervalMs` no matter how often it is called;
   * dirty items skipped by the throttle stay queued for the periodic tick.
   */
  async flushIfDirtyThrottled(minIntervalMs = 30_000): Promise<SyncCycleResult> {
    const queue = await listSyncQueue();
    if (queue.length === 0) {
      return {
        outcome: 'noop-clean',
        lastSyncAt: this.status.lastSyncAt,
        syncedBooks: 0,
        pulledBooks: 0,
        conflicts: 0,
      };
    }
    const now = this.now();
    if (this.lastThrottledFlushAt > 0 && now - this.lastThrottledFlushAt < minIntervalMs) {
      return {
        outcome: 'noop-clean',
        lastSyncAt: this.status.lastSyncAt,
        syncedBooks: 0,
        pulledBooks: 0,
        conflicts: 0,
      };
    }
    this.lastThrottledFlushAt = now;
    return this.syncNow();
  }

  /** (Re)schedules the next periodic background flush one full interval out. */
  private schedulePeriodicSync(): void {
    if (!this.periodicSyncActive) return;
    if (this.timerId !== null) {
      clearTimeout(this.timerId);
    }
    this.timerId = setTimeout(() => {
      this.timerId = null;
      void this.flushIfDirty().finally(() => this.schedulePeriodicSync());
    }, this.syncIntervalMs);
  }

  /**
   * Throttled lightweight background sync for startup and Library navigation.
   * Pulls latest remote updates without spamming requests on rapid tab switches.
   */
  async syncIfStale(minIntervalMs = 20_000): Promise<SyncCycleResult | null> {
    if (!this.getSyncProvider() || !this.isOnline()) {
      return null;
    }
    if (this.openedBookPull) return this.syncNow({ forcePull: true });
    if (this.activeSyncPromise) return this.activeSyncPromise;
    const elapsed = this.now() - this.lastBackgroundPullAt;
    if (this.lastBackgroundPullAt > 0 && elapsed >= 0 && elapsed < minIntervalMs) {
      return null;
    }
    this.lastBackgroundPullAt = this.now();
    return this.syncNow({ forcePull: true });
  }

  async notifySyncBackendChanged(backendId: string | null): Promise<void> {
    this.lastBackgroundPullAt = 0;
    this.sessionBaseMap.clear();
    if (!backendId) {
      this.updateStatus({
        lastSyncAt: null,
        lastOutcome: 'no-provider',
        lastError: undefined,
        lastErrorCode: undefined,
        lastErrorProvider: undefined,
      });
      return;
    }
    const baseline = await getSyncBackendBaseline(backendId).catch(() => null);
    const lastSyncAt = baseline?.lastSyncAt || readPersistedLastSyncAt(backendId);
    this.updateStatus({
      lastSyncAt: lastSyncAt ?? null,
      lastError: undefined,
      lastErrorCode: undefined,
      lastErrorProvider: undefined,
    });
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
    const backendId = this.resolveBackendKey(targetProvider, explicitBackendId);
    if (!backendId) {
      throw new CloudStorageError({
        code: 'INVALID_PATH',
        providerType: targetProvider.providerType,
        message: 'Missing sync backend identifier',
      });
    }
    if (!this.isOnline()) {
      throw new CloudStorageError({
        code: 'NETWORK_ERROR',
        providerType: targetProvider.providerType,
      });
    }
    const authed = await targetProvider.isAuthenticated();
    if (!authed) {
      throw new CloudStorageError({
        code: 'AUTH_EXPIRED',
        providerType: targetProvider.providerType,
        status: 401,
      });
    }
    const [remoteHistoryRaw, remoteSettingsRaw] = await Promise.all([
      targetProvider.readSyncFile(PROGRESS_INDEX_PATH),
      targetProvider.readSyncFile(SYNC_SETTINGS_PATH),
    ]);
    const remoteBundle = await this.decodeRemoteHistory(remoteHistoryRaw);
    const remoteSettings = remoteSettingsRaw
      ? decodeJsonUtf8<RemoteSettingsFile>(remoteSettingsRaw)
      : null;
    const hasRemoteData =
      // A create-only backend cannot replace an existing index, even if it is logically empty.
      (remoteHistoryRaw !== null &&
        Boolean(targetProvider.createSyncFile) &&
        !supportsVersionedWrites(targetProvider)) ||
      remoteBundle.entries.length > 0 ||
      Object.keys(remoteBundle.tombstones).length > 0 ||
      remoteSettings !== null;
    return {
      backendId,
      hasRemoteData,
      remoteEntryCount: remoteBundle.entries.length,
      remoteSettings,
      remoteBundle,
    };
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
    while (this.activeSyncPromise) {
      await this.activeSyncPromise.catch(() => {});
    }
    const run = this.runSwitchSyncBackend(targetProvider, strategy, options);
    this.activeSyncPromise = run;
    try {
      return await run;
    } finally {
      this.activeSyncPromise = null;
    }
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
    const backendId = this.resolveBackendKey(targetProvider, options?.backendId);
    if (!backendId) {
      return {
        outcome: 'no-provider',
        lastSyncAt: this.status.lastSyncAt,
        syncedBooks: 0,
        pulledBooks: 0,
        conflicts: 0,
      };
    }

    if (!this.isOnline()) {
      const remainingQueue = await listSyncQueue();
      this.updateStatus({ pendingCount: remainingQueue.length, lastOutcome: 'offline' });
      return {
        outcome: 'offline',
        lastSyncAt: this.status.lastSyncAt,
        syncedBooks: 0,
        pulledBooks: 0,
        conflicts: 0,
      };
    }

    let authed = false;
    try {
      authed = await targetProvider.isAuthenticated();
    } catch {
      authed = false;
    }
    if (!authed) {
      const remainingQueue = await listSyncQueue();
      this.updateStatus({
        pendingCount: remainingQueue.length,
        lastOutcome: 'unauthenticated',
        lastErrorCode: 'AUTH_EXPIRED',
        lastErrorProvider: targetProvider.providerType,
      });
      return {
        outcome: 'unauthenticated',
        lastSyncAt: this.status.lastSyncAt,
        syncedBooks: 0,
        pulledBooks: 0,
        conflicts: 0,
        errorCode: 'AUTH_EXPIRED',
        errorProvider: targetProvider.providerType,
      };
    }

    this.updateStatus({
      isSyncing: true,
      lastError: undefined,
      lastErrorCode: undefined,
      lastErrorProvider: undefined,
    });

    try {
      const switchQueue = await listSyncQueue();

      if (strategy === 'start-empty') {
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
          const { bookId, contentHash, updatedMeta } = await this.resolveBookSyncIdentity(meta, []);
          const prevEntry = prevByBookId.get(bookId);
          const localEntry = this.buildProgressIndexEntry(
            updatedMeta,
            st ?? {
              pathHash: updatedMeta.pathHash,
              updatedAt: prevEntry?.stateUpdatedAt ?? prevEntry?.t ?? updatedMeta.lastOpenedAt ?? 0,
              percent: prevEntry?.p ?? 0,
              anchor: prevEntry?.anchor,
              bookmarks: prevEntry?.bookmarks,
              bookmarkTombstones: prevEntry?.bookmarkTombstones,
              syncBookId: bookId,
              perBookOverrides: prevEntry?.perBookOverrides,
            },
            bookId,
            contentHash || prevEntry?.contentHash || ''
          );
          if (prevEntry)
            Object.assign(localEntry, mergeProgressTextEncoding(localEntry, prevEntry));
          cachedOnlyEntries.push(localEntry);
        }

        await this.commitHistory(
          { entries: localIndexBefore, tombstones: localTombstones },
          { entries: cachedOnlyEntries, tombstones: {} }
        );
        await deleteSyncQueueItems(switchQueue.flatMap((q) => q.id ?? []));

        const finishedAt = this.now();
        this.lastBackgroundPullAt = finishedAt;
        writePersistedLastSyncAt(backendId, finishedAt);
        await putSyncBackendBaseline({
          backendId,
          entries: [],
          tombstones: {},
          lastSyncAt: finishedAt,
          settingsUpdatedAt: getSyncedSettingsUpdatedAt(),
        });

        this.updateStatus({
          isSyncing: false,
          lastSyncAt: finishedAt,
          pendingCount: (await listSyncQueue()).length,
          lastOutcome: 'synced',
          lastError: undefined,
          lastErrorCode: undefined,
          lastErrorProvider: undefined,
        });

        this.emitSyncUpdated({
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

      const [remoteBundle, localIndexBefore, localTombstones, localBooks, localStates] =
        await Promise.all([
          this.readRemoteProgressIndexBundle(targetProvider),
          getPersistedProgressIndex(),
          getPersistedTombstones(),
          listBooks(),
          listBookStates(),
        ]);

      const stateByHash = new Map(localStates.map((s) => [s.pathHash, s]));

      {
        const nextMap = new Map<string, ProgressIndexEntry>();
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
          const { bookId, contentHash, updatedMeta } = await this.resolveBookSyncIdentity(
            meta,
            remoteBundle.entries
          );
          const existingRemote = nextMap.get(bookId);
          const prevEntry = prevByBookId.get(bookId);
          const localEntry = this.buildProgressIndexEntry(
            updatedMeta,
            st ?? {
              pathHash: updatedMeta.pathHash,
              updatedAt: prevEntry?.stateUpdatedAt ?? prevEntry?.t ?? updatedMeta.lastOpenedAt ?? 0,
              percent: prevEntry?.p ?? 0,
              anchor: prevEntry?.anchor,
              bookmarks: prevEntry?.bookmarks,
              bookmarkTombstones: prevEntry?.bookmarkTombstones,
              syncBookId: bookId,
              perBookOverrides: prevEntry?.perBookOverrides,
            },
            bookId,
            contentHash || prevEntry?.contentHash || ''
          );
          if (existingRemote) {
            const adopted = entryToBookStateRecord(updatedMeta.pathHash, existingRemote);
            const tx = (await getFolioDB()).transaction(['states', 'books'], 'readwrite');
            const current = await tx.objectStore('states').get(meta.pathHash);
            if (
              isSameCachedEdition(meta, await tx.objectStore('books').get(meta.pathHash)) &&
              JSON.stringify(current) === JSON.stringify(st)
            ) {
              await tx.objectStore('states').put(adopted);
              await tx.done;
              this.recordSessionBaseUpdatedAt(meta.pathHash, adopted.updatedAt);
              this.emitRemoteStateAdopted(adopted, st);
            }
          } else if (
            remoteBundle.tombstones[bookId] === undefined ||
            localEntry.t > remoteBundle.tombstones[bookId]!
          ) {
            nextMap.set(bookId, localEntry);
          }
        }

        await this.commitHistory(
          { entries: localIndexBefore, tombstones: localTombstones },
          { entries: [...nextMap.values()], tombstones: remoteBundle.tombstones }
        );
        const settingsTs = await this.syncSettingsWithProvider(targetProvider, false, 'pull-only');
        const assetRes = await syncCustomAssetsWithProvider(targetProvider, 'pull-cloud');
        const assetWarning =
          assetRes.warnings.length > 0 ? assetRes.warnings.slice(0, 2).join('; ') : undefined;
        await deleteSyncQueueItems(
          switchQueue
            .filter((q) => q.type !== QUEUE_TYPE_CUSTOM_ASSETS || !assetRes.failedCount)
            .flatMap((q) => q.id ?? [])
        );

        const finishedAt = this.now();
        this.lastBackgroundPullAt = finishedAt;
        writePersistedLastSyncAt(backendId, finishedAt);
        await putSyncBackendBaseline({
          backendId,
          entries: remoteBundle.entries,
          tombstones: remoteBundle.tombstones,
          lastSyncAt: finishedAt,
          settingsUpdatedAt: settingsTs,
        });

        this.updateStatus({
          isSyncing: false,
          lastSyncAt: finishedAt,
          pendingCount: (await listSyncQueue()).length,
          lastOutcome: 'synced',
          lastAssetWarning: assetWarning,
          lastError: undefined,
          lastErrorCode: undefined,
          lastErrorProvider: undefined,
        });

        this.emitSyncUpdated({
          reason: 'sync-cycle',
          pulledBooks: remoteBundle.entries.length,
          syncedBooks: 0,
        });

        return {
          outcome: 'synced',
          lastSyncAt: finishedAt,
          syncedBooks: 0,
          pulledBooks: remoteBundle.entries.length,
          conflicts: 0,
          ...(assetWarning ? { assetWarning } : {}),
        };
      }
    } catch (err) {
      return this.handleSyncCycleError(err);
    }
  }

  /**
   * Explicitly uploads the current local reading history (`progress-index.json.gz`) and
   * synced settings (`settings.json`) to the active (or specified) sync backend, updating its baseline.
   */
  async pushLocalToCloud(
    explicitProvider?: SyncProvider,
    explicitBackendId?: string
  ): Promise<SyncCycleResult> {
    while (this.activeSyncPromise) {
      await this.activeSyncPromise.catch(() => {});
    }
    const run = this.runPushLocalToCloud(explicitProvider, explicitBackendId);
    this.activeSyncPromise = run;
    try {
      return await run;
    } finally {
      this.activeSyncPromise = null;
    }
  }

  private async runPushLocalToCloud(
    explicitProvider?: SyncProvider,
    explicitBackendId?: string,
    initializeEmpty = false
  ): Promise<SyncCycleResult> {
    const provider = explicitProvider ?? this.getSyncProvider();
    const backendId = this.resolveBackendKey(provider, explicitBackendId);
    if (!provider || !backendId) {
      const queue = await listSyncQueue();
      this.updateStatus({ pendingCount: queue.length, lastOutcome: 'no-provider' });
      return {
        outcome: 'no-provider',
        lastSyncAt: this.status.lastSyncAt,
        syncedBooks: 0,
        pulledBooks: 0,
        conflicts: 0,
      };
    }

    if (!this.isOnline()) {
      const queue = await listSyncQueue();
      this.updateStatus({ pendingCount: queue.length, lastOutcome: 'offline' });
      return {
        outcome: 'offline',
        lastSyncAt: this.status.lastSyncAt,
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
      const queue = await listSyncQueue();
      this.updateStatus({
        pendingCount: queue.length,
        lastOutcome: 'unauthenticated',
        lastErrorCode: 'AUTH_EXPIRED',
        lastErrorProvider: provider.providerType,
      });
      return {
        outcome: 'unauthenticated',
        lastSyncAt: this.status.lastSyncAt,
        syncedBooks: 0,
        pulledBooks: 0,
        conflicts: 0,
        errorCode: 'AUTH_EXPIRED',
        errorProvider: provider.providerType,
      };
    }

    this.updateStatus({
      isSyncing: true,
      lastError: undefined,
      lastErrorCode: undefined,
      lastErrorProvider: undefined,
    });

    try {
      const pushQueue = await listSyncQueue();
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

      for (const meta of localBooks) {
        const st = stateByHash.get(meta.pathHash);
        if (meta.cachedWithoutReading || (!st && !(meta.lastOpenedAt > 0))) continue;
        const { bookId, contentHash, updatedMeta } = await this.resolveBookSyncIdentity(
          meta,
          Array.from(indexMap.values())
        );
        const effectiveState: BookStateRecord = st ?? {
          pathHash: updatedMeta.pathHash,
          updatedAt: updatedMeta.lastOpenedAt,
          percent: 0,
          syncBookId: bookId,
        };
        const tombAt = nextTombstones[bookId];
        const localTs = Math.max(updatedMeta.lastOpenedAt || 0, effectiveState.updatedAt || 0);
        if (tombAt !== undefined) {
          if (localTs <= tombAt) continue;
          delete nextTombstones[bookId];
        }
        const localEntry = this.buildProgressIndexEntry(
          updatedMeta,
          effectiveState,
          bookId,
          contentHash
        );
        const existing = indexMap.get(bookId);
        const included =
          existing && !st
            ? {
                ...existing,
                t: Math.max(existing.t, localTs),
                stateUpdatedAt: existing.stateUpdatedAt ?? existing.t,
                ...mergeProgressTextEncoding(existing, localEntry),
              }
            : existing
              ? mergeProgressEntry(localEntry, existing)
              : localEntry;
        indexMap.set(bookId, included);
        acknowledgements.set(updatedMeta.pathHash, included.stateUpdatedAt ?? included.t);
      }

      const sortedIndex = sortProgressIndexEntries(Array.from(indexMap.values()));
      await this.writeRemoteProgressIndex(provider, sortedIndex, nextTombstones, initializeEmpty);
      await this.commitHistory(
        { entries: localIndex, tombstones: localTombstones },
        { entries: sortedIndex, tombstones: nextTombstones }
      );
      for (const [hash, ts] of acknowledgements) this.recordSessionBaseUpdatedAt(hash, ts);
      const settingsTs = await this.syncSettingsWithProvider(provider, true, 'push-only');
      const assetRes = await syncCustomAssetsWithProvider(provider, 'push-local');
      const assetWarning =
        assetRes.warnings.length > 0 ? assetRes.warnings.slice(0, 2).join('; ') : undefined;
      await deleteSyncQueueItems(
        pushQueue
          .filter((q) => q.type !== QUEUE_TYPE_CUSTOM_ASSETS || !assetRes.failedCount)
          .flatMap((q) => q.id ?? [])
      );

      const finishedAt = this.now();
      this.lastBackgroundPullAt = finishedAt;
      writePersistedLastSyncAt(backendId, finishedAt);
      await putSyncBackendBaseline({
        backendId,
        entries: sortedIndex,
        tombstones: nextTombstones,
        lastSyncAt: finishedAt,
        settingsUpdatedAt: settingsTs,
      });

      this.updateStatus({
        isSyncing: false,
        lastSyncAt: finishedAt,
        pendingCount: (await listSyncQueue()).length,
        lastOutcome: 'synced',
        lastAssetWarning: assetWarning,
        lastError: undefined,
        lastErrorCode: undefined,
        lastErrorProvider: undefined,
      });

      this.emitSyncUpdated({
        reason: 'sync-cycle',
        pulledBooks: 0,
        syncedBooks: sortedIndex.length,
      });

      return {
        outcome: 'synced',
        lastSyncAt: finishedAt,
        syncedBooks: sortedIndex.length,
        pulledBooks: 0,
        conflicts: 0,
        ...(assetWarning ? { assetWarning } : {}),
      };
    } catch (err) {
      return this.handleSyncCycleError(err);
    }
  }

  private async handleSyncCycleError(err: unknown): Promise<SyncCycleResult> {
    const msg = err instanceof Error ? err.message : String(err);
    const remainingQueue = await listSyncQueue();
    const offlineLike = !this.isOnline() || isNetworkOrOfflineError(err);
    const outcome: SyncOutcome = offlineLike ? 'offline' : 'error';
    const errorCode: CloudErrorCode | undefined = offlineLike
      ? undefined
      : err instanceof CloudStorageError
        ? err.code
        : 'UNKNOWN';
    const errorProvider = err instanceof CloudStorageError ? err.providerType : undefined;
    if (!offlineLike) {
      console.error('[CloudSyncEngine] Cloud sync failed:', err);
    }
    this.updateStatus({
      isSyncing: false,
      pendingCount: remainingQueue.length,
      lastOutcome: outcome,
      lastError: offlineLike ? undefined : msg,
      lastErrorCode: errorCode,
      lastErrorProvider: errorProvider,
    });
    return {
      outcome,
      lastSyncAt: this.status.lastSyncAt,
      syncedBooks: 0,
      pulledBooks: 0,
      conflicts: 0,
      error: offlineLike ? undefined : msg,
      errorCode,
      errorProvider,
    };
  }

  private async runSyncCycle(
    options?: {
      forcePull?: boolean;
      fullPush?: boolean;
      openedBook?: { pathHash: string; baseUpdatedAt: number };
    },
    targetProvider?: SyncProvider,
    targetId?: string
  ): Promise<SyncCycleResult> {
    const queue = await listSyncQueue();
    const provider = targetProvider ?? this.getSyncProvider();
    const backendId = this.resolveBackendKey(provider, targetId);

    if (!provider || !backendId) {
      this.updateStatus({ pendingCount: queue.length, lastOutcome: 'no-provider' });
      return {
        outcome: 'no-provider',
        lastSyncAt: this.status.lastSyncAt,
        syncedBooks: 0,
        pulledBooks: 0,
        conflicts: 0,
      };
    }

    const baseline = await getSyncBackendBaseline(backendId).catch(() => null);
    const isInitialBackendSync = baseline === null;
    const forcePull = Boolean(options?.forcePull || options?.fullPush);
    const shouldFullPush = Boolean(
      options?.fullPush || (options?.forcePull && isInitialBackendSync)
    );

    if (!this.isOnline()) {
      this.updateStatus({ pendingCount: queue.length, lastOutcome: 'offline' });
      return {
        outcome: 'offline',
        lastSyncAt: baseline?.lastSyncAt ?? this.status.lastSyncAt,
        syncedBooks: 0,
        pulledBooks: 0,
        conflicts: 0,
      };
    }

    if (queue.length === 0 && !forcePull && !shouldFullPush) {
      return {
        outcome: 'noop-clean',
        lastSyncAt: baseline?.lastSyncAt ?? this.status.lastSyncAt,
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
      this.updateStatus({ pendingCount: queue.length, lastOutcome: 'unauthenticated' });
      return {
        outcome: 'unauthenticated',
        lastSyncAt: baseline?.lastSyncAt ?? this.status.lastSyncAt,
        syncedBooks: 0,
        pulledBooks: 0,
        conflicts: 0,
      };
    }

    this.updateStatus({
      isSyncing: true,
      pendingCount: queue.length,
      lastError: undefined,
      lastErrorCode: undefined,
      lastErrorProvider: undefined,
    });

    try {
      const {
        sortedIndex,
        mergedTombstones,
        syncedBooks,
        pulledBookIds,
        indexChanged,
        remoteEntries,
        previousStates,
      } = await this.mergeHistory(
        provider,
        baseline?.entries ?? [],
        !targetProvider,
        options?.openedBook
      );
      // Record the acknowledged common ancestor even if a subsequent settings or asset request fails.
      await putSyncBackendBaseline({
        backendId,
        entries: sortedIndex,
        tombstones: mergedTombstones,
        lastSyncAt: baseline?.lastSyncAt ?? 0,
        settingsUpdatedAt: baseline?.settingsUpdatedAt,
      });
      // Manual, visibility and startup pulls check changed or unknown hashes
      // and retry pending replacements, using the index received before merge.
      // Not on the opened-book pull (the reader checks that book itself), not
      // on dirty-only flushes from reading, and not during backend switches.
      let updatedCachedBooks = 0;
      let failedBookUpdates = 0;
      if (forcePull && !options?.openedBook && !targetProvider) {
        const sweep = await this.downloadChangedCachedBooks(remoteEntries, backendId);
        updatedCachedBooks = sweep.updated;
        failedBookUpdates = sweep.failed;
        await this.absorbDuplicateLocalBooks(remoteEntries, previousStates);
      }
      if (options?.openedBook) {
        const progressItems = queue.filter(
          (q) =>
            q.type === QUEUE_TYPE_BOOK_STATE ||
            q.type === QUEUE_TYPE_PROGRESS_INDEX ||
            q.type === 'recent'
        );
        await deleteSyncQueueItems(progressItems.flatMap((q) => q.id ?? []));
        this.updateStatus({
          isSyncing: false,
          lastOutcome: 'synced',
          pendingCount: (await listSyncQueue()).length,
        });
        this.emitSyncUpdated({
          reason: 'remote-state',
          syncedBooks,
          pulledBooks: pulledBookIds.size,
        });
        return {
          outcome: 'synced',
          lastSyncAt: this.status.lastSyncAt,
          syncedBooks,
          pulledBooks: pulledBookIds.size,
          conflicts: 0,
        };
      }
      const settingsDirty = shouldFullPush || queue.some((q) => q.type === QUEUE_TYPE_SETTINGS);
      const completedItemIds = queue
        .filter((q) => q.type !== QUEUE_TYPE_SETTINGS && q.type !== QUEUE_TYPE_CUSTOM_ASSETS)
        .flatMap((q) => q.id ?? []);
      const settingsTs = await this.syncSettingsWithProvider(provider, settingsDirty, 'merge');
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

      await deleteSyncQueueItems(completedItemIds);
      const remainingQueue = await listSyncQueue();
      const finishedAt = this.now();
      this.lastBackgroundPullAt = finishedAt;
      writePersistedLastSyncAt(backendId, finishedAt);
      await putSyncBackendBaseline({
        backendId,
        entries: sortedIndex,
        tombstones: mergedTombstones,
        lastSyncAt: finishedAt,
        settingsUpdatedAt: settingsTs,
      });

      this.updateStatus({
        isSyncing: false,
        lastSyncAt: finishedAt,
        pendingCount: remainingQueue.length,
        lastOutcome: 'synced',
        lastAssetWarning: assetWarning,
        lastError: undefined,
        lastErrorCode: undefined,
        lastErrorProvider: undefined,
      });

      if (
        forcePull ||
        syncedBooks > 0 ||
        pulledBookIds.size > 0 ||
        indexChanged ||
        assetsChanged ||
        updatedCachedBooks > 0
      ) {
        this.emitSyncUpdated({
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
    } catch (err) {
      return this.handleSyncCycleError(err);
    }
  }

  /**
   * Absorbs duplicate local records of one cloud book: when several cached
   * records share a `syncBookId` and canonical path (e.g. cached under a
   * legacy and a host-qualified WebDAV identity), and one winner record
   * already carries the edition whose hash the received index entry has
   * (its transition to the saved position therefore already happened),
   * merge the losers' pin flag and bookmarks into the winner and delete
   * the loser records/payloads. The shared index entry is deliberately
   * left untouched — no tombstone — so other devices are unaffected.
   * Losers whose anchor chapter does not resolve in the winner, or whose
   * state is fresher than the winner's, are kept for a later cycle.
   */
  private async absorbDuplicateLocalBooks(
    remoteEntries: ProgressIndexEntry[],
    previousStates: Map<string, BookStateRecord>
  ): Promise<number> {
    const entryById = new Map(remoteEntries.map((e) => [e.bookId, e]));
    const books = await listBooks().catch(() => [] as BookMetadata[]);
    const account = createHistoryAccountResolver(
      [...books, ...remoteEntries],
      this.getBookSourceProviders?.()
    );
    const groups = new Map<string, BookMetadata[]>();
    for (const book of books) {
      if (!book.syncBookId || !book.sourceId) continue;
      const key = `${book.syncBookId}|${getProviderTypeFromSourceId(book.sourceId) ?? ''}:${extractCleanRemotePath(book).split('::')[0]}::${historyArchiveMember(book) ?? ''}`;
      const group = groups.get(key);
      if (group) group.push(book);
      else groups.set(key, [book]);
    }
    let absorbed = 0;
    for (const group of groups.values()) {
      if (group.length < 2) continue;
      const entry = entryById.get(group[0]!.syncBookId!);
      if (!entry?.contentHash) continue;
      let winner = group.find(
        (b) => b.contentHash?.toLowerCase() === entry.contentHash.toLowerCase()
      );
      if (!winner?.opfsKey) continue;
      for (const copy of group) {
        if (
          copy !== winner &&
          copy.opfsKey &&
          (await isNewerBookEdition(winner, copy, previousStates.get(winner.pathHash))) &&
          (await this.fileStore.exists(copy.opfsKey))
        )
          winner = copy;
      }
      if (!winner.opfsKey || !(await this.fileStore.exists(winner.opfsKey))) continue;
      for (const loser of group) {
        if (loser.pathHash === winner.pathHash) continue;
        const [winnerState, loserState] = await Promise.all([
          getBookState(winner.pathHash),
          getBookState(loser.pathHash),
        ]);
        if (loserState && loserState.updatedAt > (winnerState?.updatedAt ?? winner.lastOpenedAt))
          continue;
        // Both records can already have the same merged anchor. Check the original
        // position against the actual winning text, including renamed chapters.
        const original = previousStates.get(loser.pathHash) ?? loserState;
        const anchor = original?.anchor;
        const identical = !!winner.contentHash && winner.contentHash === loser.contentHash;
        const sameAccount = account(winner.sourceUri) === account(loser.sourceUri);
        const hit = !identical && anchor ? await findEditionAnchor(winner, anchor) : undefined;
        if (!identical && !sameAccount && !hit) continue;
        if (!identical && anchor && !hit) {
          const ids = winner.chapterIds ?? winner.spineHrefs;
          if (
            !ids?.includes(anchor.chapterId) ||
            (anchor.contextBefore + anchor.contextAfter).trim().length >= 8
          )
            continue;
        }
        let base = winnerState ?? loserState;
        if (
          base &&
          hit &&
          base.anchor &&
          anchor &&
          base.anchor.contextBefore === anchor.contextBefore &&
          base.anchor.contextAfter === anchor.contextAfter
        ) {
          base = recalculateBookStateAfterReplace(
            loser,
            winner,
            { ...base, positionContentHash: undefined },
            this.now(),
            [hit]
          );
        }
        const mergedState = base && {
          ...base,
          pathHash: winner.pathHash,
          ...mergeBookmarks(winnerState ?? {}, loserState ?? {}),
        };
        const target = winner;
        const committed = await new CacheManager(this.fileStore).runWithQuotaRecovery(
          async () => {
            const db = await getFolioDB();
            const tx = db.transaction(
              ['books', 'states', 'chapters', 'footnotes', 'assets'],
              'readwrite'
            );
            const booksStore = tx.objectStore('books');
            const states = tx.objectStore('states');
            const [current, other, currentState, otherState] = await Promise.all([
              booksStore.get(target.pathHash),
              booksStore.get(loser.pathHash),
              states.get(target.pathHash),
              states.get(loser.pathHash),
            ]);
            if (
              !current ||
              !other ||
              current.opfsKey !== target.opfsKey ||
              other.opfsKey !== loser.opfsKey ||
              current.contentHash !== target.contentHash ||
              other.contentHash !== loser.contentHash ||
              current.syncBookId !== target.syncBookId ||
              other.syncBookId !== loser.syncBookId ||
              JSON.stringify(currentState) !== JSON.stringify(winnerState) ||
              JSON.stringify(otherState) !== JSON.stringify(loserState)
            ) {
              await tx.done;
              return false;
            }
            const range = IDBKeyRange.bound([loser.pathHash], [loser.pathHash, []], false, true);
            try {
              if (!current.isPinned && other.isPinned)
                await booksStore.put({ ...current, isPinned: true });
              if (mergedState) await states.put(mergedState);
              await states.delete(loser.pathHash);
              await booksStore.delete(loser.pathHash);
              await tx.objectStore('chapters').delete(range);
              await tx.objectStore('footnotes').delete(range);
              await tx.objectStore('assets').delete(range);
              const released =
                other.opfsKey && !(await booksStore.index('by-opfsKey').count(other.opfsKey));
              await tx.done;
              forgetPdfPassword(loser.pathHash);
              if (released && other.opfsKey)
                await this.fileStore.deleteFile(other.opfsKey).catch(() => {});
            } catch (error) {
              try {
                tx.abort();
              } catch {
                /* Already aborted by IndexedDB. */
              }
              await tx.done.catch(() => {});
              throw error;
            }
            return true;
          },
          { protectedPathHashes: [target.pathHash, loser.pathHash] }
        );
        if (!committed) continue;
        absorbed++;
      }
    }
    return absorbed;
  }

  /**
   * Re-downloads new editions of locally cached cloud books after a pull.
   * Probe missing or changed hashes and retry previously interrupted updates
   * (via `checkRemoteBookUpdate`, which itself downloads only on a live
   * meta change); unchanged cached books cost no provider requests.
   * History-only books without a local payload are left alone; per-book
   * failures are isolated so one unreadable edition cannot fail the cycle.
   * Server replacements not reflected in the index (external edits) are
   * still caught by the open-time probes.
   */
  private async downloadChangedCachedBooks(remoteEntries: ProgressIndexEntry[], backendId: string) {
    if (!this.getBookSourceProviders) return { updated: 0, failed: 0 };
    // A local reading edit can win the merge and publish its old hash before
    // the download finishes. Keep failed probes across restarts for this backend.
    const db = await getFolioDB();
    const key = 'pending-book-updates:' + backendId;
    const pending = new Map(
      (await db.get('syncCache', key))?.value as [string, string][] | undefined
    );
    const byId = new Map(remoteEntries.map((e) => [e.bookId, e]));
    const bySourceUri = new Map<string, ProgressIndexEntry>();
    for (const entry of remoteEntries) {
      if (entry.sourceUri && !historyArchiveMember(entry) && !bySourceUri.has(entry.sourceUri))
        bySourceUri.set(entry.sourceUri, entry);
    }
    const books = await listBooks();
    let updated = 0;
    let failed = 0;
    for (const book of books) {
      if (!book.sourceId || !book.opfsKey) continue;
      const cached = await this.fileStore.exists(book.opfsKey).catch(() => false);
      if (!cached) continue;
      const entry =
        (book.syncBookId ? byId.get(book.syncBookId) : undefined) ??
        (book.sourceUri && !historyArchiveMember(book)
          ? bySourceUri.get(book.sourceUri)
          : undefined) ??
        matchBookIdentity(remoteEntries, {
          contentHash: book.contentHash,
          providerHash: book.providerHash,
          providerHashKey: book.sourceId,
          pathOrUri: book.sourceUri ?? book.relativePath,
          fileName: book.fileName,
          archiveInnerPath: book.archiveInnerPath,
          title: book.title,
          author: book.authors?.[0],
          fileSize: book.fileSize,
        })?.entry;
      if (!entry) continue;
      const sameHash = Boolean(
        book.contentHash &&
        entry.contentHash &&
        book.contentHash.toLowerCase() === entry.contentHash.toLowerCase()
      );
      const retry = pending.get(book.pathHash) === book.opfsKey;
      if (sameHash && !retry) continue;
      try {
        const result = await this.checkRemoteBookUpdate(book);
        if (result.status === 'updated') updated++;
        if (result.status !== 'skipped') {
          pending.delete(book.pathHash);
          continue;
        }
      } catch {
        // Staged downloads leave the previous edition readable.
        failed++;
      }
      pending.set(book.pathHash, book.opfsKey);
    }
    const liveKeys = new Set(books.map((book) => book.pathHash));
    for (const path of pending.keys()) if (!liveKeys.has(path)) pending.delete(path);
    if (pending.size)
      await db.put('syncCache', { key, value: [...pending], updatedAt: this.now() });
    else await db.delete('syncCache', key);
    return { updated, failed };
  }

  /**
   * Background check for an updated cloud book edition (`eTag` / `size` / `mtime` changed).
   * Streams updated file to OPFS, re-parses, updates `contentHash`, and re-resolves saved `ReadingAnchor`.
   * Concurrent checks for the same book (reader open vs. sync sweep) are coalesced.
   */
  async checkRemoteBookUpdate(
    book: BookMetadata,
    signal?: AbortSignal
  ): Promise<RemoteBookUpdateResult> {
    const pending = this.remoteBookUpdateInFlight.get(book.pathHash);
    if (pending) return pending;
    const update = this.checkRemoteBookUpdateUnlocked(book, signal).finally(() =>
      this.remoteBookUpdateInFlight.delete(book.pathHash)
    );
    this.remoteBookUpdateInFlight.set(book.pathHash, update);
    return update;
  }

  private async checkRemoteBookUpdateUnlocked(
    requested: BookMetadata,
    signal?: AbortSignal
  ): Promise<RemoteBookUpdateResult> {
    const book = await getBookMetadata(requested.pathHash);
    if (!book?.sourceId || !book.opfsKey || !this.getBookSourceProviders) {
      return { status: 'skipped', reason: 'not-a-cloud-book' };
    }
    if (!this.isOnline()) {
      return { status: 'skipped', reason: 'offline' };
    }

    const providers = this.getBookSourceProviders();
    const uri = book.sourceUri ? parseSourceUri(book.sourceUri) : null;
    const sourceProvider = resolveCloudHistorySource(providers, book.sourceId, uri);
    if (!sourceProvider) {
      return { status: 'skipped', reason: 'account-mismatch' };
    }
    const account = sourceProvider.getAccountLabel?.();
    if (!(await sourceProvider.isAuthenticated())) {
      return { status: 'skipped', reason: 'unauthenticated' };
    }

    const cleanRemotePath = extractCleanRemotePath(book);
    const archiveSep = cleanRemotePath.indexOf('::');
    const outerRelativePath =
      archiveSep >= 0 ? cleanRemotePath.slice(0, archiveSep) : cleanRemotePath;

    const remoteMeta = await probeRemoteFile(sourceProvider, outerRelativePath);
    if (!remoteMeta || remoteMeta.isFolder) {
      return { status: 'skipped', reason: 'not-found' };
    }

    if (!needsRemoteSourceRefresh(book, remoteMeta)) {
      return { status: 'up-to-date' };
    }

    const staged = await stageBookReplacement({
      book,
      fileStore: this.fileStore,
      signal,
      now: this.now,
      validateSource: () => sourceProvider.getAccountLabel?.() === account,
      reparse: this.reparseBookOverride,
      write: async (key) =>
        this.fileStore.writeFromStream(
          key,
          await sourceProvider.downloadFileStream(outerRelativePath, signal)
        ),
    });
    let replacement: Awaited<ReturnType<typeof staged.commit>>;
    try {
      replacement = await staged.commit((parsed, current) => ({
        ...parsed,
        sourceId: current.sourceId,
        sourceUri: current.sourceUri,
        syncBookId: current.syncBookId,
        contentHash: staged.contentHash,
        providerHash: remoteMeta.providerHash,
        remoteEtag: remoteMeta.eTag,
        ...(book.sourceId?.startsWith('dropbox') && remoteMeta.eTag
          ? { remoteRev: remoteMeta.eTag }
          : {}),
        remoteSize: remoteMeta.size,
        remoteMtime: remoteMeta.mtime,
        remoteLastModified: remoteMeta.mtime,
      }));
    } finally {
      await staged.discard();
    }

    const { metadata: updatedMeta } = replacement;
    await upsertLocalProgressIndexForBook(updatedMeta).catch(() => {});
    await syncUpdatedBookCoverThumbnail({
      meta: updatedMeta,
      prevMeta: book,
      sourcePathKey: resolveCloudSourcePathKey({
        sourceId: updatedMeta.sourceId,
        relativePath: updatedMeta.relativePath,
        sourceUri: updatedMeta.sourceUri,
      }),
    }).catch(() => {});
    await this.markBookStateDirty(updatedMeta.pathHash).catch(() => {});
    const live = await readCachedEdition(updatedMeta.pathHash, updatedMeta);
    if (!live) return { status: 'skipped', reason: 'edition-changed' };
    this.emitRemoteBookUpdated(live.metadata, live.state);
    return { status: 'updated', ...live };
  }

  /**
   * Removes a book from reading history (`progress-index.json.gz`) without touching the
   * remote book file on cloud storage, recording a deletion tombstone so stale offline
   * devices propagate the deletion instead of resurrecting the book.
   */
  async removeBookFromHistory(params: {
    bookId?: string;
    sourceUri?: string;
    pathSuffix?: string;
    pathHash?: string;
  }): Promise<void> {
    const targetBookId = params.bookId?.trim();
    const targetUri = params.sourceUri?.trim();
    const targetSuffix = params.pathSuffix?.trim().toLowerCase();

    const matchesIndex = (entry: ProgressIndexEntry) =>
      (targetBookId && entry.bookId === targetBookId) ||
      (targetUri && entry.sourceUri === targetUri) ||
      (!targetBookId &&
        !targetUri &&
        targetSuffix &&
        entry.pathSuffix.toLowerCase() === targetSuffix);

    const deletedBookIds = new Set<string>();
    if (targetBookId) {
      deletedBookIds.add(targetBookId);
    }

    // Update local cached progress index cleanly right away.
    const localIdx = await this.getCachedOrLoadProgressIndex();
    const matchedEntries = localIdx.filter(matchesIndex);
    for (const entry of matchedEntries) deletedBookIds.add(entry.bookId);

    let matchedSourcePathKey: string | undefined;
    if (params.pathHash) {
      const localMeta = await getBookMetadata(params.pathHash);
      if (localMeta) {
        if (deletedBookIds.size === 0) {
          const id =
            localMeta.syncBookId ??
            `bk_${(localMeta.contentHash || localMeta.pathHash).slice(0, 24)}`;
          deletedBookIds.add(id);
        }
        matchedSourcePathKey = resolveCloudSourcePathKey({
          sourceId: localMeta.sourceId,
          relativePath: localMeta.relativePath,
          sourceUri: localMeta.sourceUri,
        });
      }
    }

    if (params.pathHash) {
      // Saved PDF passwords are device-local and leave with the history entry.
      forgetPdfPassword(params.pathHash);
      await deleteCoverThumbnail(params.pathHash).catch(() => {});
    }
    // Local copies matched only by bookId/sourceUri also lose theirs.
    for (const meta of await listBooks().catch(() => [] as BookMetadata[])) {
      if (
        deletedBookIds.has(meta.syncBookId ?? '') ||
        deletedBookIds.has(`bk_${(meta.contentHash || meta.pathHash).slice(0, 24)}`) ||
        (targetUri && meta.sourceUri === targetUri)
      ) {
        forgetPdfPassword(meta.pathHash);
      }
    }
    if (matchedSourcePathKey) {
      await deleteCoverThumbnailForBook({ sourcePathKey: matchedSourcePathKey }).catch(() => {});
    }
    for (const entry of matchedEntries) {
      const entrySourceKey = resolveCloudSourcePathKey({
        sourceId: entry.sourceId,
        sourceUri: entry.sourceUri,
      });
      if (entrySourceKey) {
        await deleteCoverThumbnailForBook({ sourcePathKey: entrySourceKey }).catch(() => {});
      }
    }
    for (const id of deletedBookIds) await deleteCoverThumbnail(id).catch(() => {});
    await this.recordHistoryDeletions(deletedBookIds, this.now());
    this.emitSyncUpdated({ reason: 'history-removed', pulledBooks: 0, syncedBooks: 0 });

    await this.markProgressIndexDirty();
    await this.flushIfDirty();
  }

  /**
   * Manually prunes unpinned history entries older than `maxAgeMs` (default 365 days),
   * recording deletion tombstones so pruned items propagate across devices cleanly.
   */
  async pruneOldHistoryEntries(
    maxAgeMs = 365 * 24 * 60 * 60 * 1000
  ): Promise<{ removedCount: number }> {
    const now = this.now();
    const cutoff = now - Math.max(0, maxAgeMs);
    const [localBooks, localIdx] = await Promise.all([
      listBooks(),
      this.getCachedOrLoadProgressIndex(),
    ]);

    const protectedBookIds = new Set<string>();
    for (const meta of localBooks) {
      if (meta.isPinned && meta.syncBookId) {
        protectedBookIds.add(meta.syncBookId);
      }
    }

    const removedIds = new Set<string>();
    const removedEntries: ProgressIndexEntry[] = [];
    for (const entry of localIdx) {
      if (!protectedBookIds.has(entry.bookId) && entry.t > 0 && entry.t < cutoff) {
        removedIds.add(entry.bookId);
        removedEntries.push(entry);
      }
    }

    if (removedIds.size === 0) {
      return { removedCount: 0 };
    }

    // Also remove any unpinned cached local copy & cover thumbnail corresponding to pruned history entries
    for (const meta of localBooks) {
      if (meta.isPinned) continue;
      const fallbackId =
        meta.syncBookId ?? `bk_${(meta.contentHash || meta.pathHash).slice(0, 24)}`;
      if (removedIds.has(fallbackId)) {
        forgetPdfPassword(meta.pathHash);
        await removeBookPayload(meta.pathHash, this.fileStore);
        await deleteBookState(meta.pathHash);
        await deleteCoverThumbnailForBook({
          bookId: fallbackId,
          pathHash: meta.pathHash,
          sourcePathKey: resolveCloudSourcePathKey({
            sourceId: meta.sourceId,
            relativePath: meta.relativePath,
            sourceUri: meta.sourceUri,
          }),
        }).catch(() => {});
      }
    }
    for (const entry of removedEntries) {
      await deleteCoverThumbnailForBook({
        bookId: entry.bookId,
        sourcePathKey: resolveCloudSourcePathKey({
          sourceId: entry.sourceId,
          sourceUri: entry.sourceUri,
        }),
      }).catch(() => {});
    }

    await this.recordHistoryDeletions(removedIds, now);
    this.emitSyncUpdated({ reason: 'history-removed', pulledBooks: 0, syncedBooks: 0 });

    await this.markProgressIndexDirty();
    await this.flushIfDirty();

    return { removedCount: removedIds.size };
  }

  /**
   * Start periodic background sync (`60s` when dirty) and browser lifecycle flush hooks
   * (`visibilitychange`, `pagehide`, `online`, and synced settings changes).
   */
  startLifecycleListeners(): () => void {
    if (this.cleanupListeners) {
      return this.cleanupListeners;
    }

    const onVisibilityChange = () => {
      if (typeof document === 'undefined') return;
      if (document.visibilityState === 'hidden') {
        void this.flushIfDirty();
      } else if (document.visibilityState === 'visible') {
        // Returning to the app: pull anything changed elsewhere (throttled).
        void this.syncIfStale();
      }
    };
    const onPageHide = () => {
      void this.flushIfDirty();
    };
    const onOnline = () => {
      void this.flushIfDirty();
    };

    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibilityChange);
    }
    if (typeof window !== 'undefined') {
      window.addEventListener('pagehide', onPageHide);
      window.addEventListener('online', onOnline);
    }

    const unsubSettings = subscribeSyncedSettingsDirty(() => {
      void this.markSettingsDirty();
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

  async resetLocalSyncState(): Promise<void> {
    this.sessionBaseMap.clear();
    this.cachedProgressIndex = null;
    this.lastBackgroundPullAt = 0;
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
const globalSyncUpdatedListeners = new Set<(event: SyncUpdatedEvent) => void>();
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

export function subscribeSyncUpdated(listener: (event: SyncUpdatedEvent) => void): () => void {
  globalSyncUpdatedListeners.add(listener);
  return () => {
    globalSyncUpdatedListeners.delete(listener);
  };
}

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
  globalSyncUpdatedListeners.clear();
  globalEngineReadyListeners.clear();
}
