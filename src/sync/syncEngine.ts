import {
  getLanguagePreference,
  type LanguagePreference,
  setLanguagePreference,
} from '@/i18n';
import { getPlatform } from '@/platform';
import type { HeavyComputeAdapter, LocalFileStore } from '@/platform/types';
import {
  clearPersistedSyncCache,
  clearSyncQueue,
  deleteBookContentData,
  deleteBookState,
  deleteCoverThumbnail,
  deleteSyncQueueItems,
  enqueueSyncItem,
  getBookChapters,
  getBookMetadata,
  getBookState,
  getPersistedProgressIndex,
  getPersistedProgressIndexRevision,
  getPersistedTombstones,
  getSyncBackendBaseline,
  listBooks,
  listBookStates,
  listSyncQueue,
  putBookMetadata,
  putBookState,
  putPersistedProgressIndex,
  putPersistedTombstones,
  putSyncBackendBaseline,
  readPersistedLastSyncAt,
  writePersistedLastSyncAt,
} from '@/storage/db';
import {
  deleteCoverThumbnailForBook,
  resolveCloudSourcePathKey,
  syncUpdatedBookCoverThumbnail,
} from '@/storage/coverThumbnails';
import { type CloudErrorCode, CloudStorageError } from '@/storage/errors';
import type { BookSourceProvider, SyncProvider } from '@/storage/providers';
import {
  applyRemoteSyncedSettings,
  getSyncedSettingsUpdatedAt,
  loadSyncedSettings,
  setSyncedSettingsUpdatedAt,
  subscribeSyncedSettingsDirty,
} from '@/storage/settingsStore';
import type {
  BookMetadata,
  BookStateRecord,
  SyncQueueItem,
} from '@/types/book';
import type { SyncedReaderSettings } from '@/types/reader';
import { type AssetSyncResult, syncCustomAssetsWithProvider } from './assetSync';
import {
  computeSampledContentHash,
  matchBookIdentity,
  type ProgressIndexEntry,
} from './bookIdentity';
import { resolveStateConflict } from './conflictResolution';
import {
  buildCleanSourceUri,
  buildLocalProgressIndexEntry,
  extractCleanRemotePath,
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
  getBookSourceProvider?: (sourceId: string) => BookSourceProvider | undefined;
  fileStore?: LocalFileStore;
  compute?: HeavyComputeAdapter;
  reparseBook?: (meta: BookMetadata) => Promise<BookMetadata>;
  isOnline?: () => boolean;
  now?: () => number;
  syncIntervalMs?: number;
  onStatusChange?: (status: SyncEngineStatus) => void;
  onRemoteStateAdopted?: (state: BookStateRecord) => void;
  onBookConflict?: (conflict: SyncConflictEvent) => void;
  onRemoteBookUpdated?: (meta: BookMetadata, state?: BookStateRecord) => void;
  onSyncUpdated?: (event: SyncUpdatedEvent) => void;
}

const SYNC_CACHE_PROGRESS_KEY = '__sync_cache_progress-index.json.gz';

function entryToBookStateRecord(pathHash: string, entry: ProgressIndexEntry): BookStateRecord {
  return {
    pathHash,
    updatedAt: entry.t,
    percent: entry.p,
    anchor: entry.anchor,
    bookmarks: entry.bookmarks,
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
  if (parsed.tombstones && typeof parsed.tombstones === 'object' && !Array.isArray(parsed.tombstones)) {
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

function mergeProgressEntry(
  base: ProgressIndexEntry,
  incoming: ProgressIndexEntry
): ProgressIndexEntry {
  const baseT = base.t || 0;
  const incomingT = incoming.t || 0;
  const winner = incomingT > baseT ? incoming : base;
  const loser = incomingT > baseT ? base : incoming;
  const mergedHashes =
    base.providerHashes || incoming.providerHashes
      ? { ...(loser.providerHashes ?? {}), ...(winner.providerHashes ?? {}) }
      : undefined;
  return {
    ...loser,
    ...winner,
    contentHash: winner.contentHash || loser.contentHash,
    sourceUri: winner.sourceUri ?? loser.sourceUri,
    sourceId: winner.sourceId ?? loser.sourceId,
    providerHashes: mergedHashes,
    format: winner.format ?? loser.format,
    title: winner.title ?? loser.title,
    author: winner.author ?? loser.author,
    anchor: winner.anchor ?? loser.anchor,
    bookmarks: winner.bookmarks !== undefined ? winner.bookmarks : loser.bookmarks,
    perBookOverrides: winner.perBookOverrides ?? loser.perBookOverrides,
  };
}

function areEntriesEquivalent(a: ProgressIndexEntry, b: ProgressIndexEntry): boolean {
  return (
    a.bookId === b.bookId &&
    a.t === b.t &&
    a.p === b.p &&
    a.contentHash === b.contentHash &&
    a.sourceUri === b.sourceUri &&
    a.anchor?.chapterIndex === b.anchor?.chapterIndex &&
    a.anchor?.charOffset === b.anchor?.charOffset &&
    (a.bookmarks?.length ?? 0) === (b.bookmarks?.length ?? 0)
  );
}

export class CloudSyncEngine {
  private readonly getSyncProvider: () => SyncProvider | null;
  private readonly getActiveSyncSourceId?: () => string | null;
  private readonly getBookSourceProvider?: (sourceId: string) => BookSourceProvider | undefined;
  private readonly fileStoreOverride?: LocalFileStore;
  private readonly computeOverride?: HeavyComputeAdapter;
  private readonly reparseBookOverride?: (meta: BookMetadata) => Promise<BookMetadata>;
  private readonly isOnline: () => boolean;
  private readonly now: () => number;
  private readonly syncIntervalMs: number;

  private readonly onStatusChange?: (status: SyncEngineStatus) => void;
  private readonly onRemoteStateAdopted?: (state: BookStateRecord) => void;
  private readonly onBookConflict?: (conflict: SyncConflictEvent) => void;
  private readonly onRemoteBookUpdated?: (meta: BookMetadata, state?: BookStateRecord) => void;
  private readonly onSyncUpdatedCallback?: (event: SyncUpdatedEvent) => void;

  private readonly eventSubscribers = new Set<{
    onStatusChange?: (status: SyncEngineStatus) => void;
    onRemoteStateAdopted?: (state: BookStateRecord) => void;
    onBookConflict?: (conflict: SyncConflictEvent) => void;
    onRemoteBookUpdated?: (meta: BookMetadata, state?: BookStateRecord) => void;
    onSyncUpdated?: (event: SyncUpdatedEvent) => void;
  }>();

  private readonly sessionBaseMap = new Map<string, number>();
  private activeSyncPromise: Promise<SyncCycleResult> | null = null;
  private lastBackgroundPullAt = 0;
  private timerId: ReturnType<typeof setInterval> | null = null;
  private cleanupListeners: (() => void) | null = null;
  private cachedProgressIndex: ProgressIndexEntry[] | null = null;
  private cachedProgressIndexRev = -1;
  private status: SyncEngineStatus = {
    isSyncing: false,
    lastSyncAt: null,
    pendingCount: 0,
    lastOutcome: 'noop-clean',
  };

  constructor(options: CloudSyncEngineOptions) {
    this.getSyncProvider = options.getSyncProvider;
    this.getActiveSyncSourceId = options.getActiveSyncSourceId;
    this.getBookSourceProvider = options.getBookSourceProvider;
    this.fileStoreOverride = options.fileStore;
    this.computeOverride = options.compute;
    this.reparseBookOverride = options.reparseBook;
    this.isOnline =
      options.isOnline ??
      (() => (typeof navigator !== 'undefined' && typeof navigator.onLine === 'boolean' ? navigator.onLine : true));
    this.now = options.now ?? (() => Date.now());
    this.syncIntervalMs = options.syncIntervalMs ?? DEFAULT_SYNC_INTERVAL_MS;
    this.onStatusChange = options.onStatusChange;
    this.onRemoteStateAdopted = options.onRemoteStateAdopted;
    this.onBookConflict = options.onBookConflict;
    this.onRemoteBookUpdated = options.onRemoteBookUpdated;
    this.onSyncUpdatedCallback = options.onSyncUpdated;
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
    onRemoteStateAdopted?: (state: BookStateRecord) => void;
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

  private emitRemoteStateAdopted(state: BookStateRecord): void {
    this.onRemoteStateAdopted?.(state);
    for (const sub of this.eventSubscribers) {
      sub.onRemoteStateAdopted?.(state);
    }
  }

  private emitBookConflict(conflict: SyncConflictEvent): void {
    this.onBookConflict?.(conflict);
    for (const sub of this.eventSubscribers) {
      sub.onBookConflict?.(conflict);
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
    if (!bookId && remoteIndex.length > 0) {
      const matched = matchBookIdentity(remoteIndex, {
        contentHash: contentHash || undefined,
        providerHash: meta.providerHash,
        providerHashKey: meta.sourceId ?? providerType,
        pathOrUri: sourceUri,
        fileName: meta.fileName,
        title: meta.title,
        author: meta.authors[0],
      });
      if (matched) {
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
      const latestMeta = await getBookMetadata(meta.pathHash);
      if (!latestMeta) {
        return { bookId, contentHash, updatedMeta: meta };
      }
      const updatedMeta: BookMetadata = {
        ...latestMeta,
        syncBookId: latestMeta.syncBookId ?? bookId,
        contentHash: contentHash || latestMeta.contentHash,
        sourceUri,
      };
      await putBookMetadata(updatedMeta);
      return { bookId, contentHash, updatedMeta };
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

  private async persistAndCacheProgressIndex(entries: ProgressIndexEntry[]): Promise<ProgressIndexEntry[]> {
    const sorted = sortProgressIndexEntries(entries);
    await putPersistedProgressIndex(sorted);
    this.cachedProgressIndex = sorted;
    this.cachedProgressIndexRev = getPersistedProgressIndexRevision();
    return sorted;
  }

  async readRemoteProgressIndexBundle(
    provider: SyncProvider
  ): Promise<{ entries: ProgressIndexEntry[]; tombstones: DeletionTombstones }> {
    const raw = await provider.readSyncFile(PROGRESS_INDEX_PATH);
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
    tombstones?: DeletionTombstones
  ): Promise<void> {
    const sorted = await this.persistAndCacheProgressIndex(entries);
    const resolvedTombstones = tombstones ?? (await getPersistedTombstones());
    const hasTombstones = Object.keys(resolvedTombstones).length > 0;
    const payload: ProgressIndexEntry[] | RemoteProgressIndexFile = hasTombstones
      ? { entries: sorted, tombstones: resolvedTombstones }
      : sorted;
    if (tombstones !== undefined) {
      await putPersistedTombstones(resolvedTombstones);
    }
    const compressed = await encodeJsonGzip(payload, this.compute);
    await this.writeLocalCacheBytes(SYNC_CACHE_PROGRESS_KEY, compressed);
    await provider.writeSyncFile(PROGRESS_INDEX_PATH, compressed, 'application/gzip');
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
    const currentRev = getPersistedProgressIndexRevision();
    if (
      this.cachedProgressIndex &&
      this.cachedProgressIndexRev === currentRev &&
      this.cachedProgressIndex.length > 0
    ) {
      return this.cachedProgressIndex;
    }
    try {
      const persisted = await getPersistedProgressIndex();
      if (persisted.length > 0) {
        const sorted = sortProgressIndexEntries(persisted);
        this.cachedProgressIndex = sorted;
        this.cachedProgressIndexRev = getPersistedProgressIndexRevision();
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
        const { entries: list } = parseProgressIndexPayload(parsed);
        if (list.length > 0) {
          return await this.persistAndCacheProgressIndex(list).catch(() => list);
        }
        return list;
      } catch {
        // Ignore corrupt local sync cache and fall back to remote.
      }
    }
    const provider = this.getSyncProvider();
    if (provider && this.isOnline() && (await provider.isAuthenticated().catch(() => false))) {
      try {
        const remote = await this.readRemoteProgressIndex(provider);
        if (remote.length > 0) {
          return await this.persistAndCacheProgressIndex(remote);
        }
        return remote;
      } catch {
        return [];
      }
    }
    return [];
  }

  private buildProgressIndexEntry(
    meta: BookMetadata,
    state: BookStateRecord,
    bookId: string,
    contentHash: string
  ): ProgressIndexEntry {
    return buildLocalProgressIndexEntry(meta, state, bookId, contentHash);
  }

  private async syncSettingsWithProvider(
    provider: SyncProvider,
    localSettingsDirty: boolean,
    mode: 'merge' | 'push-only' | 'pull-only' = 'merge',
    preloadedRemoteSettings?: RemoteSettingsFile | null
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

    let remoteFile: RemoteSettingsFile | null;
    if (preloadedRemoteSettings !== undefined) {
      remoteFile = preloadedRemoteSettings;
    } else {
      const remoteRaw = await provider.readSyncFile(SYNC_SETTINGS_PATH);
      remoteFile = remoteRaw ? decodeJsonUtf8<RemoteSettingsFile>(remoteRaw) : null;
    }
    const localUpdatedAt = getSyncedSettingsUpdatedAt();

    if (mode === 'pull-only') {
      if (remoteFile) {
        const effectiveRemoteTs = remoteFile.updatedAt > 0 ? remoteFile.updatedAt : this.now();
        applyRemoteSyncedSettings(remoteFile.settings, effectiveRemoteTs);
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

    if (shouldPush) {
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

    if (remoteFile && remoteFile.updatedAt > localUpdatedAt) {
      applyRemoteSyncedSettings(remoteFile.settings, remoteFile.updatedAt);
      if (
        remoteFile.language === 'auto' ||
        remoteFile.language === 'en' ||
        remoteFile.language === 'ru'
      ) {
        setLanguagePreference(remoteFile.language);
      }
      return remoteFile.updatedAt;
    }
    return localUpdatedAt;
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
    this.recordSessionBaseUpdatedAt(meta.pathHash, sessionBaseUpdatedAt);
    if (!this.isOnline()) return { outcome: 'skipped' };

    const provider = this.getSyncProvider();
    if (!provider || !(await provider.isAuthenticated())) {
      return { outcome: 'skipped' };
    }

    const remoteIndex = await this.readRemoteProgressIndex(provider);
    const { bookId, updatedMeta } = await this.resolveBookSyncIdentity(meta, remoteIndex);
    const remoteEntry = remoteIndex.find((entry) => entry.bookId === bookId);
    if (!remoteEntry) {
      // Push local opened state into progress-index.json.gz when this book isn't on cloud yet.
      await this.markBookStateDirty(updatedMeta.pathHash);
      void this.flushIfDirty();
      return { outcome: 'up-to-date' };
    }

    const localState: BookStateRecord = (await getBookState(updatedMeta.pathHash)) ?? {
      pathHash: updatedMeta.pathHash,
      updatedAt: sessionBaseUpdatedAt,
      percent: 0,
      syncBookId: bookId,
    };
    const remoteState = entryToBookStateRecord(updatedMeta.pathHash, remoteEntry);

    const resolution = resolveStateConflict(sessionBaseUpdatedAt, localState, remoteState);
    if (resolution.outcome === 'remote-silent') {
      await putBookState(resolution.winner);
      this.recordSessionBaseUpdatedAt(updatedMeta.pathHash, resolution.winner.updatedAt);
      this.emitRemoteStateAdopted(resolution.winner);
      this.emitSyncUpdated({ reason: 'remote-state', pulledBooks: 1, syncedBooks: 0 });
      return { outcome: 'remote-adopted', state: resolution.winner };
    }
    if (resolution.outcome === 'conflict') {
      const conflict: SyncConflictEvent = {
        pathHash: updatedMeta.pathHash,
        bookId,
        local: resolution.local,
        remote: resolution.remote,
      };
      this.emitBookConflict(conflict);
      return { outcome: 'conflict', conflict };
    }
    return { outcome: 'up-to-date' };
  }

  /**
   * Flushes pending dirty items in IndexedDB `syncQueue` AND pulls latest remote index/settings.
   * Silently no-ops while offline or unauthenticated without losing dirty queue items.
   */
  async syncNow(options?: { forcePull?: boolean; fullPush?: boolean }): Promise<SyncCycleResult> {
    if (this.activeSyncPromise) {
      return this.activeSyncPromise;
    }
    this.activeSyncPromise = this.runSyncCycle(options);
    try {
      return await this.activeSyncPromise;
    } finally {
      this.activeSyncPromise = null;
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
   * Throttled lightweight background sync for startup and Library navigation.
   * Pulls latest remote updates without spamming requests on rapid tab switches.
   */
  async syncIfStale(minIntervalMs = 20_000): Promise<SyncCycleResult | null> {
    if (!this.getSyncProvider() || !this.isOnline()) {
      return null;
    }
    if (this.activeSyncPromise) {
      return this.activeSyncPromise;
    }
    const elapsed = this.now() - this.lastBackgroundPullAt;
    if (this.lastBackgroundPullAt > 0 && elapsed >= 0 && elapsed < minIntervalMs) {
      return null;
    }
    this.lastBackgroundPullAt = this.now();
    return this.syncNow({ forcePull: true });
  }

  async notifySyncBackendChanged(backendId: string | null): Promise<void> {
    this.lastBackgroundPullAt = 0;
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
    const [remoteBundle, remoteSettingsRaw] = await Promise.all([
      this.readRemoteProgressIndexBundle(targetProvider),
      targetProvider.readSyncFile(SYNC_SETTINGS_PATH),
    ]);
    const remoteSettings = remoteSettingsRaw
      ? decodeJsonUtf8<RemoteSettingsFile>(remoteSettingsRaw)
      : null;
    const hasRemoteData =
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
   * - `'upload-local'` / `'use-local'`: uploads local history & settings to target backend (overwriting remote).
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
    if (this.activeSyncPromise) {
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
      return this.runPushLocalToCloud(targetProvider, options?.backendId);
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
      const preloadedProbe = options?.preloadedProbe;
      if (strategy === 'start-empty') {
        const [localIndexBefore, localBooks, localStates] = await Promise.all([
          getPersistedProgressIndex(),
          listBooks(),
          listBookStates(),
        ]);
        const stateByHash = new Map(localStates.map((s) => [s.pathHash, s]));
        const prevByBookId = new Map(localIndexBefore.map((e) => [e.bookId, e]));
        const cachedOnlyEntries: ProgressIndexEntry[] = [];

        for (const meta of localBooks) {
          const st = stateByHash.get(meta.pathHash);
          const { bookId, contentHash, updatedMeta } = await this.resolveBookSyncIdentity(
            meta,
            []
          );
          const prevEntry = prevByBookId.get(bookId);
          cachedOnlyEntries.push(
            this.buildProgressIndexEntry(
              updatedMeta,
              st ?? {
                pathHash: updatedMeta.pathHash,
                updatedAt: prevEntry?.t ?? updatedMeta.lastOpenedAt ?? 0,
                percent: prevEntry?.p ?? 0,
                anchor: prevEntry?.anchor,
                bookmarks: prevEntry?.bookmarks,
                syncBookId: bookId,
                perBookOverrides: prevEntry?.perBookOverrides,
              },
              bookId,
              contentHash || prevEntry?.contentHash || ''
            )
          );
        }

        const sortedIndex = await this.persistAndCacheProgressIndex(cachedOnlyEntries);
        await putPersistedTombstones({});
        await this.persistLocalSnapshotBackup(sortedIndex, {});
        await clearSyncQueue();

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
          pendingCount: 0,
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
          preloadedProbe
            ? Promise.resolve(preloadedProbe.remoteBundle)
            : this.readRemoteProgressIndexBundle(targetProvider),
          getPersistedProgressIndex(),
          getPersistedTombstones(),
          listBooks(),
          listBookStates(),
        ]);

      const stateByHash = new Map(localStates.map((s) => [s.pathHash, s]));

      if (strategy === 'use-cloud' || strategy === 'load-remote-only') {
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
              updatedAt: prevEntry?.t ?? updatedMeta.lastOpenedAt ?? 0,
              percent: prevEntry?.p ?? 0,
              anchor: prevEntry?.anchor,
              bookmarks: prevEntry?.bookmarks,
              syncBookId: bookId,
              perBookOverrides: prevEntry?.perBookOverrides,
            },
            bookId,
            contentHash || prevEntry?.contentHash || ''
          );
          if (existingRemote) {
            if ((existingRemote.t || 0) > (localEntry.t || 0)) {
              const adopted = entryToBookStateRecord(updatedMeta.pathHash, existingRemote);
              await putBookState(adopted);
              this.recordSessionBaseUpdatedAt(updatedMeta.pathHash, adopted.updatedAt);
              this.emitRemoteStateAdopted(adopted);
              nextMap.set(bookId, mergeProgressEntry(localEntry, existingRemote));
            } else {
              nextMap.set(bookId, mergeProgressEntry(existingRemote, localEntry));
            }
          } else {
            nextMap.set(bookId, localEntry);
          }
        }

        const sortedIndex = await this.persistAndCacheProgressIndex(Array.from(nextMap.values()));
        await putPersistedTombstones(remoteBundle.tombstones);
        await this.persistLocalSnapshotBackup(sortedIndex, remoteBundle.tombstones);
        const settingsTs = await this.syncSettingsWithProvider(
          targetProvider,
          false,
          'pull-only',
          preloadedProbe?.remoteSettings
        );
        const assetRes = await syncCustomAssetsWithProvider(targetProvider, 'pull-cloud');
        const assetWarning =
          assetRes.warnings.length > 0 ? assetRes.warnings.slice(0, 2).join('; ') : undefined;
        await clearSyncQueue();

        const finishedAt = this.now();
        this.lastBackgroundPullAt = finishedAt;
        writePersistedLastSyncAt(backendId, finishedAt);
        await putSyncBackendBaseline({
          backendId,
          entries: sortedIndex,
          tombstones: remoteBundle.tombstones,
          lastSyncAt: finishedAt,
          settingsUpdatedAt: settingsTs,
        });

        this.updateStatus({
          isSyncing: false,
          lastSyncAt: finishedAt,
          pendingCount: 0,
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

      // Strategy: 'merge' / 'merge-upload' (recommended default for populated remote)
      const mergedTombstones = mergeTombstones(localTombstones, remoteBundle.tombstones);
      const indexMap = new Map<string, ProgressIndexEntry>();
      for (const remoteEntry of remoteBundle.entries) {
        const tombAt = mergedTombstones[remoteEntry.bookId];
        if (tombAt !== undefined && remoteEntry.t <= tombAt) {
          continue;
        }
        if (tombAt !== undefined && remoteEntry.t > tombAt) {
          delete mergedTombstones[remoteEntry.bookId];
        }
        indexMap.set(remoteEntry.bookId, remoteEntry);
      }

      const prevIds = new Set(localIndexBefore.map((e) => e.bookId));
      const localHandledBookIds = new Set<string>();

      for (const localEntry of localIndexBefore) {
        const tombAt = mergedTombstones[localEntry.bookId];
        if (tombAt !== undefined) {
          if (localEntry.t <= tombAt) {
            continue;
          }
          delete mergedTombstones[localEntry.bookId];
        }
        localHandledBookIds.add(localEntry.bookId);
        const existingRemote = indexMap.get(localEntry.bookId);
        if (!existingRemote) {
          indexMap.set(localEntry.bookId, localEntry);
        } else {
          indexMap.set(localEntry.bookId, mergeProgressEntry(localEntry, existingRemote));
        }
      }

      // Ensure any locally cached/opened books are also represented at latest local state
      for (const meta of localBooks) {
        const st = stateByHash.get(meta.pathHash);
        if (!st && !(meta.lastOpenedAt > 0)) continue;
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
        const tombAt = mergedTombstones[bookId];
        const localTs = Math.max(updatedMeta.lastOpenedAt || 0, effectiveState.updatedAt || 0);
        if (tombAt !== undefined) {
          if (localTs <= tombAt) continue;
          delete mergedTombstones[bookId];
        }
        const localEntry = this.buildProgressIndexEntry(
          updatedMeta,
          effectiveState,
          bookId,
          contentHash
        );
        const existing = indexMap.get(bookId);
        if (!existing) {
          indexMap.set(bookId, localEntry);
        } else if (existing.t > effectiveState.updatedAt && !localHandledBookIds.has(bookId)) {
          const adopted = entryToBookStateRecord(updatedMeta.pathHash, existing);
          await putBookState(adopted);
          this.recordSessionBaseUpdatedAt(updatedMeta.pathHash, adopted.updatedAt);
          this.emitRemoteStateAdopted(adopted);
          indexMap.set(bookId, mergeProgressEntry(localEntry, existing));
        } else {
          indexMap.set(bookId, mergeProgressEntry(existing, localEntry));
          this.recordSessionBaseUpdatedAt(updatedMeta.pathHash, Math.max(effectiveState.updatedAt, existing.t));
        }
      }

      const sortedIndex = sortProgressIndexEntries(Array.from(indexMap.values()));
      await this.writeRemoteProgressIndex(targetProvider, sortedIndex, mergedTombstones);
      const settingsTs = await this.syncSettingsWithProvider(
        targetProvider,
        true,
        'merge',
        preloadedProbe?.remoteSettings
      );
      const assetRes = await syncCustomAssetsWithProvider(targetProvider, 'merge');
      const assetWarning =
        assetRes.warnings.length > 0 ? assetRes.warnings.slice(0, 2).join('; ') : undefined;
      await clearSyncQueue();

      let pulledBooks = 0;
      for (const e of sortedIndex) {
        if (!prevIds.has(e.bookId)) pulledBooks += 1;
      }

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
        pendingCount: 0,
        lastOutcome: 'synced',
        lastAssetWarning: assetWarning,
        lastError: undefined,
        lastErrorCode: undefined,
        lastErrorProvider: undefined,
      });

      this.emitSyncUpdated({
        reason: 'sync-cycle',
        pulledBooks,
        syncedBooks: sortedIndex.length,
      });

      return {
        outcome: 'synced',
        lastSyncAt: finishedAt,
        syncedBooks: sortedIndex.length,
        pulledBooks,
        conflicts: 0,
        ...(assetWarning ? { assetWarning } : {}),
      };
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
    if (this.activeSyncPromise) {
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
    explicitBackendId?: string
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
        if (!st && !(meta.lastOpenedAt > 0)) continue;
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
        indexMap.set(bookId, existing ? mergeProgressEntry(existing, localEntry) : localEntry);
        this.recordSessionBaseUpdatedAt(updatedMeta.pathHash, localEntry.t);
      }

      const sortedIndex = sortProgressIndexEntries(Array.from(indexMap.values()));
      await this.writeRemoteProgressIndex(provider, sortedIndex, nextTombstones);
      const settingsTs = await this.syncSettingsWithProvider(provider, true, 'push-only');
      const assetRes = await syncCustomAssetsWithProvider(provider, 'push-local');
      const assetWarning =
        assetRes.warnings.length > 0 ? assetRes.warnings.slice(0, 2).join('; ') : undefined;
      await clearSyncQueue();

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
        pendingCount: 0,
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

  private async runSyncCycle(options?: {
    forcePull?: boolean;
    fullPush?: boolean;
  }): Promise<SyncCycleResult> {
    const queue = await listSyncQueue();
    const provider = this.getSyncProvider();
    const backendId = this.resolveBackendKey(provider);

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
      const dirtyBookPathHashes = new Set<string>();
      const completedItemIds: number[] = [];
      let settingsDirty = false;
      let indexDirty = false;

      for (const item of queue) {
        if (item.type === QUEUE_TYPE_BOOK_STATE && item.pathHash) {
          dirtyBookPathHashes.add(item.pathHash);
        } else if (item.type === QUEUE_TYPE_SETTINGS) {
          settingsDirty = true;
        } else if (item.type === QUEUE_TYPE_PROGRESS_INDEX || item.type === 'recent') {
          indexDirty = true;
        } else if (item.type === QUEUE_TYPE_CUSTOM_ASSETS) {
          // Handled inside syncCustomAssetsWithProvider below.
        } else if (item.id !== undefined) {
          completedItemIds.push(item.id);
        }
      }

      const preExistingBookHashes = new Set<string>();
      if (shouldFullPush) {
        const [allLocalBooks, allLocalStates] = await Promise.all([
          listBooks(),
          listBookStates(),
        ]);
        const localStateSet = new Set(allLocalStates.map((s) => s.pathHash));
        for (const meta of allLocalBooks) {
          if (!localStateSet.has(meta.pathHash) && !(meta.lastOpenedAt > 0)) {
            continue;
          }
          if (!dirtyBookPathHashes.has(meta.pathHash)) {
            preExistingBookHashes.add(meta.pathHash);
            dirtyBookPathHashes.add(meta.pathHash);
          }
        }
        if (getSyncedSettingsUpdatedAt() > 0) {
          settingsDirty = true;
        }
        if (dirtyBookPathHashes.size > 0) {
          indexDirty = true;
        }
      }

      const [remoteIndexBundle, localIndexBefore, localTombstones] = await Promise.all([
        this.readRemoteProgressIndexBundle(provider),
        getPersistedProgressIndex(),
        getPersistedTombstones(),
      ]);

      const prevIndexIds = new Set(localIndexBefore.map((entry) => entry.bookId));
      const remoteTombstones = remoteIndexBundle.tombstones;
      const mergedTombstones = mergeTombstones(localTombstones, remoteTombstones);

      const indexMap = new Map<string, ProgressIndexEntry>();
      for (const entry of remoteIndexBundle.entries) {
        indexMap.set(entry.bookId, entry);
      }

      let indexChanged = !areTombstonesEqual(mergedTombstones, remoteTombstones);
      let deletedLocally = false;
      let syncedBooks = 0;
      let conflicts = 0;
      const pushedBookIds = new Set<string>();
      const pulledBookIds = new Set<string>();
      const handledBookIds = new Set<string>();

      for (const pathHash of dirtyBookPathHashes) {
        const queueItemsForBook = queue.filter(
          (q): q is SyncQueueItem & { id: number } =>
            q.type === QUEUE_TYPE_BOOK_STATE && q.pathHash === pathHash && q.id !== undefined
        );
        const [meta, existingLocalState] = await Promise.all([
          getBookMetadata(pathHash),
          getBookState(pathHash),
        ]);
        if (!meta) {
          completedItemIds.push(...queueItemsForBook.map((q) => q.id));
          continue;
        }

        let localState = existingLocalState;
        if (!localState && meta.lastOpenedAt > 0) {
          localState = {
            pathHash: meta.pathHash,
            updatedAt: meta.lastOpenedAt,
            percent: 0,
            syncBookId: meta.syncBookId,
          };
          await putBookState(localState);
        }
        if (!localState) {
          completedItemIds.push(...queueItemsForBook.map((q) => q.id));
          continue;
        }

        const { bookId, contentHash, updatedMeta } = await this.resolveBookSyncIdentity(
          meta,
          Array.from(indexMap.values())
        );
        handledBookIds.add(bookId);

        const tombAt = mergedTombstones[bookId];
        if (tombAt !== undefined) {
          const localTs = Math.max(updatedMeta.lastOpenedAt || 0, localState.updatedAt || 0);
          if (localTs > tombAt) {
            // Re-opened later than deletion -> clear tombstone so book re-enters history cleanly.
            delete mergedTombstones[bookId];
            if (remoteTombstones[bookId] !== undefined) {
              indexChanged = true;
            }
          } else {
            if (updatedMeta.opfsKey) {
              await this.fileStore.deleteFile(updatedMeta.opfsKey).catch(() => {});
            }
            await deleteBookContentData(updatedMeta.pathHash);
            await deleteBookState(updatedMeta.pathHash);
            if (indexMap.delete(bookId)) indexChanged = true;
            deletedLocally = true;
            completedItemIds.push(...queueItemsForBook.map((q) => q.id));
            continue;
          }
        }

        const existingRemote = indexMap.get(bookId);
        const sessionBase = this.sessionBaseMap.get(pathHash) ?? 0;

        if (existingRemote) {
          const remoteAsRecord = entryToBookStateRecord(pathHash, existingRemote);

          if (shouldFullPush && (preExistingBookHashes.has(pathHash) || sessionBase === 0)) {
            if (remoteAsRecord.updatedAt > localState.updatedAt) {
              await putBookState(remoteAsRecord);
              this.recordSessionBaseUpdatedAt(pathHash, remoteAsRecord.updatedAt);
              this.emitRemoteStateAdopted(remoteAsRecord);
              pulledBookIds.add(bookId);
              completedItemIds.push(...queueItemsForBook.map((q) => q.id));
              continue;
            }
            if (remoteAsRecord.updatedAt === localState.updatedAt) {
              this.recordSessionBaseUpdatedAt(pathHash, remoteAsRecord.updatedAt);
              if (localState.anchor && !existingRemote.anchor) {
                indexMap.set(
                  bookId,
                  this.buildProgressIndexEntry(updatedMeta, localState, bookId, contentHash)
                );
                indexChanged = true;
              }
              completedItemIds.push(...queueItemsForBook.map((q) => q.id));
              continue;
            }
            // Local is strictly newer -> fall through to push local state.
          } else {
            const resolution = resolveStateConflict(sessionBase, localState, remoteAsRecord);

            if (resolution.outcome === 'conflict') {
              conflicts += 1;
              this.emitBookConflict({
                pathHash,
                bookId,
                local: resolution.local,
                remote: resolution.remote,
              });
              // Keep queue item until user picks "Jump to cloud" or "Keep local".
              continue;
            }

            if (resolution.outcome === 'remote-silent') {
              await putBookState(resolution.winner);
              this.recordSessionBaseUpdatedAt(pathHash, resolution.winner.updatedAt);
              this.emitRemoteStateAdopted(resolution.winner);
              pulledBookIds.add(bookId);
              completedItemIds.push(...queueItemsForBook.map((q) => q.id));
              continue;
            }
          }
        }

        const idxEntry = this.buildProgressIndexEntry(updatedMeta, localState, bookId, contentHash);

        if (localState.syncBookId !== bookId) {
          await putBookState({ ...localState, syncBookId: bookId });
        }
        this.recordSessionBaseUpdatedAt(pathHash, localState.updatedAt);

        indexMap.set(bookId, idxEntry);
        indexChanged = true;

        pushedBookIds.add(bookId);
        syncedBooks += 1;
        completedItemIds.push(...queueItemsForBook.map((q) => q.id));
      }

      if (indexDirty && dirtyBookPathHashes.size === 0) {
        // Rebuild/merge unified progress index from local opened books when queued directly.
        const [books, states] = await Promise.all([listBooks(), listBookStates()]);
        const stateByHash = new Map(states.map((s) => [s.pathHash, s]));
        for (const meta of books) {
          const st = stateByHash.get(meta.pathHash);
          if (!st) continue;
          const { bookId, contentHash, updatedMeta } = await this.resolveBookSyncIdentity(
            meta,
            Array.from(indexMap.values())
          );
          handledBookIds.add(bookId);
          const tombAt = mergedTombstones[bookId];
          if (tombAt !== undefined) {
            const localTs = Math.max(updatedMeta.lastOpenedAt || 0, st.updatedAt || 0);
            if (localTs <= tombAt) {
              continue;
            }
            delete mergedTombstones[bookId];
            if (remoteTombstones[bookId] !== undefined) {
              indexChanged = true;
            }
          }
          const nextEntry = this.buildProgressIndexEntry(updatedMeta, st, bookId, contentHash);
          const prevEntry = indexMap.get(bookId);
          if (!prevEntry || prevEntry.t < nextEntry.t || prevEntry.p !== nextEntry.p) {
            indexMap.set(bookId, nextEntry);
            indexChanged = true;
          }
        }
      }

      // Preserve and union existing local progressIndex entries (including remote-only history
      // entries when syncing with an unbaselined/empty backend or merging offline history).
      for (const localEntry of localIndexBefore) {
        if (handledBookIds.has(localEntry.bookId)) continue;
        const tombAt = mergedTombstones[localEntry.bookId];
        if (tombAt !== undefined) {
          if ((localEntry.t || 0) <= tombAt) {
            continue;
          }
          delete mergedTombstones[localEntry.bookId];
          if (remoteTombstones[localEntry.bookId] !== undefined) {
            indexChanged = true;
          }
        }
        const existingRemote = indexMap.get(localEntry.bookId);
        if (!existingRemote) {
          indexMap.set(localEntry.bookId, localEntry);
          indexChanged = true;
        } else {
          const mergedEntry = mergeProgressEntry(localEntry, existingRemote);
          indexMap.set(localEntry.bookId, mergedEntry);
          if (!areEntriesEquivalent(mergedEntry, existingRemote)) {
            indexChanged = true;
          }
        }
      }

      // Propagate tombstones across non-dirty local books and indexMap (or prune if re-opened).
      if (Object.keys(mergedTombstones).length > 0) {
        for (const [bookId, tombAt] of Object.entries({ ...mergedTombstones })) {
          const idxEntry = indexMap.get(bookId);
          const remoteTs = idxEntry?.t ?? 0;
          if (remoteTs > tombAt) {
            // Re-opened on another device after deletion -> clear tombstone cleanly.
            delete mergedTombstones[bookId];
            if (remoteTombstones[bookId] !== undefined) {
              indexChanged = true;
            }
            continue;
          }
          if (idxEntry) {
            indexMap.delete(bookId);
            indexChanged = true;
            await deleteCoverThumbnailForBook({
              bookId,
              sourcePathKey: resolveCloudSourcePathKey({
                sourceId: idxEntry.sourceId,
                sourceUri: idxEntry.sourceUri,
              }),
            }).catch(() => {});
          }
        }

        if (Object.keys(mergedTombstones).length > 0) {
          const [allBooks, allStates] = await Promise.all([listBooks(), listBookStates()]);
          const stateByHash = new Map(allStates.map((s) => [s.pathHash, s]));
          for (const meta of allBooks) {
            const st = stateByHash.get(meta.pathHash);
            const fallbackId = `bk_${(meta.contentHash || meta.pathHash).slice(0, 24)}`;
            const matchedBookId = [meta.syncBookId, st?.syncBookId, fallbackId].find(
              (id): id is string => Boolean(id && mergedTombstones[id] !== undefined)
            );
            if (!matchedBookId) continue;
            const tombAt = mergedTombstones[matchedBookId]!;
            const localTs = Math.max(meta.lastOpenedAt || 0, st?.updatedAt || 0);
            if (localTs <= tombAt) {
              if (meta.opfsKey) {
                await this.fileStore.deleteFile(meta.opfsKey).catch(() => {});
              }
              await deleteBookContentData(meta.pathHash);
              await deleteBookState(meta.pathHash);
              await deleteCoverThumbnailForBook({
                bookId: matchedBookId,
                pathHash: meta.pathHash,
                sourcePathKey: resolveCloudSourcePathKey({
                  sourceId: meta.sourceId,
                  relativePath: meta.relativePath,
                  sourceUri: meta.sourceUri,
                }),
              }).catch(() => {});
              deletedLocally = true;
            } else {
              delete mergedTombstones[matchedBookId];
              indexChanged = true;
            }
          }
        }
      }

      if (!areTombstonesEqual(mergedTombstones, remoteTombstones)) {
        indexChanged = true;
      }

      const sortedIndex = await this.persistAndCacheProgressIndex(Array.from(indexMap.values()));
      await putPersistedTombstones(mergedTombstones);
      await this.persistLocalSnapshotBackup(sortedIndex, mergedTombstones);

      if (forcePull) {
        for (const entry of sortedIndex) {
          if (!prevIndexIds.has(entry.bookId) && !pushedBookIds.has(entry.bookId)) {
            pulledBookIds.add(entry.bookId);
          }
        }
      }

      if (indexChanged) {
        await this.writeRemoteProgressIndex(provider, sortedIndex, mergedTombstones);
      }
      if (indexDirty) {
        for (const q of queue) {
          if (
            (q.type === QUEUE_TYPE_PROGRESS_INDEX || q.type === 'recent') &&
            q.id !== undefined
          ) {
            completedItemIds.push(q.id);
          }
        }
      }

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
        deletedLocally ||
        assetsChanged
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
        conflicts,
        ...(assetWarning ? { assetWarning } : {}),
      };
    } catch (err) {
      return this.handleSyncCycleError(err);
    }
  }

  /**
   * Background check for an updated cloud book edition (`eTag` / `size` / `mtime` changed).
   * Streams updated file to OPFS, re-parses, updates `contentHash`, and re-resolves saved `ReadingAnchor`.
   */
  async checkRemoteBookUpdate(
    book: BookMetadata,
    signal?: AbortSignal
  ): Promise<RemoteBookUpdateResult> {
    if (!book.sourceId || !book.opfsKey || !this.getBookSourceProvider) {
      return { status: 'skipped', reason: 'not-a-cloud-book' };
    }
    if (!this.isOnline()) {
      return { status: 'skipped', reason: 'offline' };
    }

    const sourceProvider = this.getBookSourceProvider(book.sourceId);
    if (!sourceProvider || !(await sourceProvider.isAuthenticated())) {
      return { status: 'skipped', reason: 'unauthenticated' };
    }

    const cleanRemotePath = extractCleanRemotePath(book);
    const archiveSep = cleanRemotePath.indexOf('::');
    const outerRelativePath =
      archiveSep >= 0 ? cleanRemotePath.slice(0, archiveSep) : cleanRemotePath;

    const remoteMeta = await sourceProvider.getFileMeta(outerRelativePath);
    if (!remoteMeta || remoteMeta.isFolder) {
      return { status: 'skipped', reason: 'not-found' };
    }

    const unchanged =
      remoteMeta.eTag === book.remoteEtag &&
      remoteMeta.size === book.remoteSize &&
      remoteMeta.mtime === book.remoteMtime;
    if (unchanged) {
      return { status: 'up-to-date' };
    }

    const stream = await sourceProvider.downloadFileStream(outerRelativePath, signal);
    await this.fileStore.writeFromStream(book.opfsKey, stream);

    const updatedBlob = await this.fileStore.getFile(book.opfsKey);
    const newContentHash = updatedBlob ? await computeSampledContentHash(updatedBlob) : book.contentHash;

    const reparse =
      this.reparseBookOverride ??
      (async (target: BookMetadata): Promise<BookMetadata> => {
        const basePath =
          target.archiveInnerPath && target.relativePath.includes('::')
            ? target.relativePath.slice(0, target.relativePath.indexOf('::'))
            : target.relativePath;
        const outerName = target.archiveInnerPath
          ? basePath.split('/').pop() || target.fileName
          : target.fileName;
        const { ingestFromOpfs } = await import('@/parsers/ingestService');
        const result = await ingestFromOpfs(
          {
            opfsKey: target.opfsKey!,
            relativePath: basePath,
            fileName: outerName,
            zipCodepage: target.zipCodepage,
            archiveInnerPath: target.archiveInnerPath,
          },
          this.fileStore
        );
        if (result.kind !== 'book') {
          throw new Error('Expected book ingest result during remote update re-parse');
        }
        return result.metadata;
      });

    const reparsed = await reparse(book);
    const latestBook = await getBookMetadata(book.pathHash);
    const updatedMeta: BookMetadata = {
      ...reparsed,
      isPinned: latestBook?.isPinned ?? book.isPinned,
      sourceId: book.sourceId,
      sourceUri: book.sourceUri,
      syncBookId: latestBook?.syncBookId ?? book.syncBookId,
      contentHash: newContentHash,
      providerHash: remoteMeta.providerHash,
      remoteEtag: remoteMeta.eTag,
      ...(book.sourceId?.startsWith('dropbox') && remoteMeta.eTag ? { remoteRev: remoteMeta.eTag } : {}),
      remoteSize: remoteMeta.size,
      remoteMtime: remoteMeta.mtime,
      remoteLastModified: remoteMeta.mtime,
    };
    await putBookMetadata(updatedMeta);

    const [savedState, parsedChapters] = await Promise.all([
      getBookState(updatedMeta.pathHash),
      getBookChapters(updatedMeta.pathHash).catch(() => []),
    ]);
    const updatedState = recalculateBookStateAfterReplace(
      book,
      updatedMeta,
      savedState,
      this.now(),
      parsedChapters
    );
    if (updatedState) {
      await putBookState(updatedState);
    }

    await upsertLocalProgressIndexForBook(updatedMeta, updatedState).catch(() => {});
    await syncUpdatedBookCoverThumbnail({
      meta: updatedMeta,
      prevMeta: book,
      sourcePathKey: resolveCloudSourcePathKey({
        sourceId: updatedMeta.sourceId,
        relativePath: updatedMeta.relativePath,
        sourceUri: updatedMeta.sourceUri,
      }),
    }).catch(() => {});
    await this.markBookStateDirty(updatedMeta.pathHash);
    this.emitRemoteBookUpdated(updatedMeta, updatedState);
    return { status: 'updated', metadata: updatedMeta, state: updatedState };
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
      (targetSuffix && entry.pathSuffix.toLowerCase() === targetSuffix);

    const deletedBookIds = new Set<string>();
    if (targetBookId) {
      deletedBookIds.add(targetBookId);
    }

    // Update local cached progress index cleanly right away.
    const localIdx = await this.getCachedOrLoadProgressIndex();
    const matchedEntries: ProgressIndexEntry[] = [];
    const nextIdx: ProgressIndexEntry[] = [];
    for (const entry of localIdx) {
      if (matchesIndex(entry)) {
        deletedBookIds.add(entry.bookId);
        matchedEntries.push(entry);
      } else {
        nextIdx.push(entry);
      }
    }
    if (nextIdx.length !== localIdx.length) {
      const sortedNextIdx = await this.persistAndCacheProgressIndex(nextIdx);
      await this.writeLocalCacheBytes(
        SYNC_CACHE_PROGRESS_KEY,
        await encodeJsonGzip(sortedNextIdx, this.compute)
      );
    }

    let matchedSourcePathKey: string | undefined;
    if (params.pathHash) {
      const localMeta = await getBookMetadata(params.pathHash);
      if (localMeta) {
        if (deletedBookIds.size === 0) {
          const id = localMeta.syncBookId ?? `bk_${(localMeta.contentHash || localMeta.pathHash).slice(0, 24)}`;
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
      await deleteCoverThumbnail(params.pathHash).catch(() => {});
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
    const deletedAt = this.now();
    const tombstones = await getPersistedTombstones();
    for (const id of deletedBookIds) {
      tombstones[id] = Math.max(tombstones[id] ?? 0, deletedAt);
      await deleteCoverThumbnail(id).catch(() => {});
    }
    await putPersistedTombstones(tombstones);
    this.emitSyncUpdated({ reason: 'history-removed', pulledBooks: 0, syncedBooks: 0 });

    // Best-effort sync deletion to cloud (never touches actual remote book binary!).
    const provider = this.getSyncProvider();
    let remoteSynced = false;
    if (provider && this.isOnline() && (await provider.isAuthenticated().catch(() => false))) {
      try {
        const remoteBundle = await this.readRemoteProgressIndexBundle(provider);
        const filteredRemote = remoteBundle.entries.filter(
          (e) => !matchesIndex(e) && !deletedBookIds.has(e.bookId)
        );
        const mergedTombstones = mergeTombstones(remoteBundle.tombstones, tombstones);
        const mergedMap = new Map<string, ProgressIndexEntry>();
        for (const e of filteredRemote) mergedMap.set(e.bookId, e);
        for (const e of nextIdx) {
          const prev = mergedMap.get(e.bookId);
          mergedMap.set(e.bookId, prev ? mergeProgressEntry(prev, e) : e);
        }
        const mergedFilteredIdx = sortProgressIndexEntries(Array.from(mergedMap.values()));
        if (
          mergedFilteredIdx.length !== remoteBundle.entries.length ||
          !areTombstonesEqual(mergedTombstones, remoteBundle.tombstones)
        ) {
          await this.writeRemoteProgressIndex(provider, mergedFilteredIdx, mergedTombstones);
        } else {
          await putPersistedTombstones(mergedTombstones);
        }
        remoteSynced = true;
      } catch {
        // Offline / transient network errors shouldn't block local history removal.
      }
    }

    if (!remoteSynced && deletedBookIds.size > 0) {
      await this.markProgressIndexDirty();
    }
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
    const nextIdx: ProgressIndexEntry[] = [];
    for (const entry of localIdx) {
      if (!protectedBookIds.has(entry.bookId) && entry.t > 0 && entry.t < cutoff) {
        removedIds.add(entry.bookId);
        removedEntries.push(entry);
      } else {
        nextIdx.push(entry);
      }
    }

    if (removedIds.size === 0) {
      return { removedCount: 0 };
    }

    // Also remove any unpinned cached local copy & cover thumbnail corresponding to pruned history entries
    for (const meta of localBooks) {
      if (meta.isPinned) continue;
      const fallbackId = meta.syncBookId ?? `bk_${(meta.contentHash || meta.pathHash).slice(0, 24)}`;
      if (removedIds.has(fallbackId)) {
        if (meta.opfsKey) {
          await this.fileStore.deleteFile(meta.opfsKey).catch(() => {});
        }
        await deleteBookContentData(meta.pathHash);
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

    const sortedNextIdx = await this.persistAndCacheProgressIndex(nextIdx);

    const tombstones = await getPersistedTombstones();
    for (const id of removedIds) {
      tombstones[id] = Math.max(tombstones[id] ?? 0, now);
    }
    await putPersistedTombstones(tombstones);
    await this.writeLocalCacheBytes(
      SYNC_CACHE_PROGRESS_KEY,
      await encodeJsonGzip(
        Object.keys(tombstones).length > 0
          ? { entries: sortedNextIdx, tombstones }
          : sortedNextIdx,
        this.compute
      )
    );
    this.emitSyncUpdated({ reason: 'history-removed', pulledBooks: 0, syncedBooks: 0 });

    const provider = this.getSyncProvider();
    let syncedRemote = false;
    if (provider && this.isOnline() && (await provider.isAuthenticated().catch(() => false))) {
      try {
        const remoteBundle = await this.readRemoteProgressIndexBundle(provider);
        const mergedTombstones = mergeTombstones(remoteBundle.tombstones, tombstones);
        const mergedMap = new Map<string, ProgressIndexEntry>();
        for (const e of remoteBundle.entries) {
          if (!removedIds.has(e.bookId)) mergedMap.set(e.bookId, e);
        }
        for (const e of sortedNextIdx) {
          const prev = mergedMap.get(e.bookId);
          mergedMap.set(e.bookId, prev ? mergeProgressEntry(prev, e) : e);
        }
        await this.writeRemoteProgressIndex(
          provider,
          sortProgressIndexEntries(Array.from(mergedMap.values())),
          mergedTombstones
        );
        syncedRemote = true;
      } catch {
        // Offline / transient network errors shouldn't discard local pruning.
      }
    }
    if (!syncedRemote) {
      await this.markProgressIndexDirty();
    }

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
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
        void this.flushIfDirty();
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

    this.timerId = setInterval(() => {
      void this.flushIfDirty();
    }, this.syncIntervalMs);

    const stop = () => {
      if (this.timerId !== null) {
        clearInterval(this.timerId);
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
    this.cachedProgressIndexRev = -1;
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

let defaultSyncEngine: CloudSyncEngine | null = null;
const globalSyncUpdatedListeners = new Set<(event: SyncUpdatedEvent) => void>();
const globalEngineReadyListeners = new Set<(engine: CloudSyncEngine) => void>();

export function configureCloudSyncEngine(options: CloudSyncEngineOptions): CloudSyncEngine {
  if (defaultSyncEngine) {
    defaultSyncEngine.stopLifecycleListeners();
  }
  defaultSyncEngine = new CloudSyncEngine(options);
  for (const listener of globalEngineReadyListeners) {
    listener(defaultSyncEngine);
  }
  return defaultSyncEngine;
}

export function getCloudSyncEngine(): CloudSyncEngine | null {
  return defaultSyncEngine;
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
  defaultSyncEngine?.stopLifecycleListeners();
  defaultSyncEngine = null;
  globalSyncUpdatedListeners.clear();
  globalEngineReadyListeners.clear();
}
