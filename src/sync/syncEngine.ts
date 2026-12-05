import {
  getLanguagePreference,
  type LanguagePreference,
  setLanguagePreference,
} from '@/i18n';
import { ingestFromOpfs } from '@/parsers/ingestService';
import { getPlatform } from '@/platform';
import type { HeavyComputeAdapter, LocalFileStore } from '@/platform/types';
import { resolveChapterIndexForAnchor } from '@/reader/anchor';
import {
  clearPersistedSyncCache,
  clearSyncQueue,
  deleteBookContentData,
  deleteBookState,
  deleteSyncQueueItems,
  enqueueSyncItem,
  getBookMetadata,
  getBookState,
  getPersistedProgressIndex,
  getPersistedSyncRecent,
  getPersistedTombstones,
  listBooks,
  listBookStates,
  listSyncQueue,
  putBookMetadata,
  putBookState,
  putPersistedProgressIndex,
  putPersistedSyncRecent,
  putPersistedTombstones,
} from '@/storage/db';
import {
  type BookSourceProvider,
  formatSourceUri,
  parseSourceUri,
  stripLocalCloudCachePrefix,
  type SyncProvider,
} from '@/storage/providers';
import {
  applyRemoteSyncedSettings,
  getSyncedSettingsUpdatedAt,
  loadSyncedSettings,
  setSyncedSettingsUpdatedAt,
  subscribeSyncedSettingsDirty,
} from '@/storage/settingsStore';
import type {
  BookmarkItem,
  BookMetadata,
  BookStateRecord,
  ReadingAnchor,
  SyncQueueItem,
} from '@/types/book';
import type { SyncedReaderSettings } from '@/types/reader';
import {
  computeSampledContentHash,
  matchBookIdentity,
  normalizeFileName,
  normalizePathSuffix,
  type ProgressIndexEntry,
} from './bookIdentity';
import { resolveStateConflict } from './conflictResolution';

export const PROGRESS_INDEX_PATH = 'progress-index.json.gz';
export const RECENT_BOOKS_PATH = 'recent.json';
export const SYNC_SETTINGS_PATH = 'settings.json';
export const DEFAULT_SYNC_INTERVAL_MS = 60_000;

export const QUEUE_TYPE_BOOK_STATE = 'book-state';
export const QUEUE_TYPE_SETTINGS = 'settings';
export const QUEUE_TYPE_RECENT = 'recent';

export interface RecentBookEntry {
  bookId: string;
  sourceId?: string;
  sourceUri?: string;
  relativePath?: string;
  fileName: string;
  format?: string;
  title: string;
  author?: string;
  percent: number;
  lastOpenedAt: number;
}

export type DeletionTombstones = Record<string, number>;

export interface RemoteProgressIndexFile {
  entries: ProgressIndexEntry[];
  tombstones?: DeletionTombstones;
}

export interface RemoteRecentFile {
  updatedAt: number;
  items: RecentBookEntry[];
}

export interface RemoteBookStateFile {
  bookId: string;
  updatedAt: number;
  percent: number;
  anchor?: ReadingAnchor;
  bookmarks?: BookmarkItem[];
  perBookOverrides?: Record<string, unknown>;
  contentHash?: string;
  pathSuffix?: string;
  fileName?: string;
  sourceUri?: string;
  providerHashes?: Record<string, string>;
  format?: string;
  title?: string;
  author?: string;
}

export interface RemoteSettingsFile {
  updatedAt: number;
  settings: SyncedReaderSettings;
  language?: LanguagePreference;
}

export interface CatalogFileEntry {
  id: string;
  name: string;
  relativePath: string;
  size: number;
  mtime: number;
  eTag?: string;
  providerHash?: string;
}

export interface SourceCatalogFile {
  sourceId: string;
  providerType: string;
  generatedAt: number;
  entries: CatalogFileEntry[];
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
  error?: string;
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
  lastError?: string;
}

export interface CloudSyncEngineOptions {
  getSyncProvider: () => SyncProvider | null;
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

const SUPPORTED_CATALOG_EXTENSIONS = ['.fb2.zip', '.fb2', '.epub', '.zip', '.7z', '.rar'];
const SYNC_CACHE_PROGRESS_KEY = '__sync_cache_progress-index.json.gz';
const SYNC_CACHE_RECENT_KEY = '__sync_cache_recent.json';

function getCatalogCacheKey(sourceId: string): string {
  return `__sync_cache_${getCatalogSyncPath(sourceId)}`;
}

export function isSupportedCatalogFileName(name: string): boolean {
  const lower = name.trim().toLowerCase();
  return SUPPORTED_CATALOG_EXTENSIONS.some((ext) => lower.endsWith(ext));
}

export function sanitizeCatalogSourceId(sourceId: string): string {
  const cleaned = sourceId.trim().replace(/[^a-zA-Z0-9._-]/g, '_');
  return cleaned || 'default';
}

export function getCatalogSyncPath(sourceId: string): string {
  return `catalog-${sanitizeCatalogSourceId(sourceId)}.json.gz`;
}

export function getBookStateSyncPath(bookId: string): string {
  return `states/${bookId}.json`;
}

function getProviderTypeFromSourceId(sourceId?: string): string | undefined {
  if (!sourceId) return undefined;
  const idx = sourceId.indexOf(':');
  return (idx >= 0 ? sourceId.slice(0, idx) : sourceId).toLowerCase();
}

function extractCleanRemotePath(meta: Pick<BookMetadata, 'relativePath' | 'sourceUri'>): string {
  if (meta.sourceUri) {
    const parsed = parseSourceUri(meta.sourceUri);
    if (parsed) {
      return stripLocalCloudCachePrefix(parsed.relativePath);
    }
  }
  return stripLocalCloudCachePrefix(meta.relativePath);
}

function buildCleanSourceUri(meta: BookMetadata): string {
  const providerType = getProviderTypeFromSourceId(meta.sourceId) ?? 'local';
  const cleanPath = extractCleanRemotePath(meta);
  if (meta.sourceUri) {
    const parsed = parseSourceUri(meta.sourceUri);
    if (parsed) {
      return formatSourceUri({
        providerType: parsed.providerType,
        accountLabel: parsed.accountLabel,
        relativePath: cleanPath,
      });
    }
  }
  return formatSourceUri({
    providerType,
    relativePath: cleanPath,
  });
}

function normalizeRecentEntry(entry: RecentBookEntry): RecentBookEntry {
  const parsedUri = entry.sourceUri ? parseSourceUri(entry.sourceUri) : null;
  const cleanPath = entry.relativePath
    ? stripLocalCloudCachePrefix(entry.relativePath)
    : parsedUri
      ? stripLocalCloudCachePrefix(parsedUri.relativePath)
      : undefined;
  const cleanSourceUri = parsedUri
    ? formatSourceUri({
        providerType: parsedUri.providerType,
        accountLabel: parsedUri.accountLabel,
        relativePath: cleanPath ?? stripLocalCloudCachePrefix(parsedUri.relativePath),
      })
    : entry.sourceUri;
  return {
    ...entry,
    sourceUri: cleanSourceUri,
    relativePath: cleanPath,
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
  if (Array.isArray(parsed)) return { entries: parsed, tombstones: {} };
  const entries = Array.isArray(parsed.entries) ? parsed.entries : [];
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

const LAST_SYNC_AT_STORAGE_KEY = 'folio-reader-last-sync-at-v1';

function readPersistedLastSyncAt(): number | null {
  try {
    if (typeof window !== 'undefined' && typeof window.localStorage?.getItem === 'function') {
      const raw = window.localStorage.getItem(LAST_SYNC_AT_STORAGE_KEY);
      const n = raw ? Number(raw) : 0;
      return Number.isFinite(n) && n > 0 ? n : null;
    }
  } catch {
    // Ignore storage read errors.
  }
  return null;
}

function writePersistedLastSyncAt(ts: number | null): void {
  try {
    if (typeof window !== 'undefined' && typeof window.localStorage?.setItem === 'function') {
      if (ts && ts > 0) {
        window.localStorage.setItem(LAST_SYNC_AT_STORAGE_KEY, String(ts));
      } else {
        window.localStorage.removeItem(LAST_SYNC_AT_STORAGE_KEY);
      }
    }
  } catch {
    // Ignore storage write errors.
  }
}

export class CloudSyncEngine {
  private readonly getSyncProvider: () => SyncProvider | null;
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
  private status: SyncEngineStatus = {
    isSyncing: false,
    lastSyncAt: null,
    pendingCount: 0,
    lastOutcome: 'noop-clean',
  };

  constructor(options: CloudSyncEngineOptions) {
    this.getSyncProvider = options.getSyncProvider;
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
    this.status.lastSyncAt = readPersistedLastSyncAt();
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

  async markRecentDirty(): Promise<void> {
    await enqueueSyncItem({
      type: QUEUE_TYPE_RECENT,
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
      const updatedMeta: BookMetadata = {
        ...meta,
        syncBookId: bookId,
        contentHash: contentHash || meta.contentHash,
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

  async readRemoteProgressIndexBundle(
    provider: SyncProvider
  ): Promise<{ entries: ProgressIndexEntry[]; tombstones: DeletionTombstones }> {
    const raw = await provider.readSyncFile(PROGRESS_INDEX_PATH);
    if (!raw) {
      this.cachedProgressIndex = [];
      await putPersistedProgressIndex([]);
      return { entries: [], tombstones: {} };
    }
    await this.writeLocalCacheBytes(SYNC_CACHE_PROGRESS_KEY, raw);
    const parsed = await decodeJsonGzip<
      ProgressIndexEntry[] | { entries?: ProgressIndexEntry[]; tombstones?: unknown }
    >(raw, this.compute);
    const { entries, tombstones } = parseProgressIndexPayload(parsed);
    this.cachedProgressIndex = entries;
    await putPersistedProgressIndex(entries);
    return { entries, tombstones };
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
    this.cachedProgressIndex = entries;
    await putPersistedProgressIndex(entries);
    const resolvedTombstones = tombstones ?? (await getPersistedTombstones());
    const hasTombstones = Object.keys(resolvedTombstones).length > 0;
    const payload: ProgressIndexEntry[] | RemoteProgressIndexFile = hasTombstones
      ? { entries, tombstones: resolvedTombstones }
      : entries;
    if (tombstones !== undefined) {
      await putPersistedTombstones(resolvedTombstones);
    }
    const compressed = await encodeJsonGzip(payload, this.compute);
    await this.writeLocalCacheBytes(SYNC_CACHE_PROGRESS_KEY, compressed);
    await provider.writeSyncFile(PROGRESS_INDEX_PATH, compressed, 'application/gzip');
  }

  async getCachedOrLoadProgressIndex(): Promise<ProgressIndexEntry[]> {
    if (this.cachedProgressIndex && this.cachedProgressIndex.length > 0) {
      return this.cachedProgressIndex;
    }
    try {
      const persisted = await getPersistedProgressIndex();
      if (persisted.length > 0) {
        this.cachedProgressIndex = persisted;
        return persisted;
      }
    } catch {
      // Fall back to OPFS/IDB byte cache if IndexedDB syncCache is unavailable.
    }
    const cachedRaw = await this.readLocalCacheBytes(SYNC_CACHE_PROGRESS_KEY);
    if (cachedRaw) {
      try {
        const parsed = await decodeJsonGzip<ProgressIndexEntry[] | { entries?: ProgressIndexEntry[] }>(
          cachedRaw,
          this.compute
        );
        const list = Array.isArray(parsed)
          ? parsed
          : Array.isArray(parsed?.entries)
            ? parsed.entries
            : [];
        this.cachedProgressIndex = list;
        if (list.length > 0) {
          await putPersistedProgressIndex(list).catch(() => {});
        }
        return list;
      } catch {
        // Ignore corrupt local sync cache and fall back to remote.
      }
    }
    const provider = this.getSyncProvider();
    if (provider && this.isOnline() && (await provider.isAuthenticated().catch(() => false))) {
      try {
        return await this.readRemoteProgressIndex(provider);
      } catch {
        return [];
      }
    }
    return [];
  }

  async readRemoteRecent(provider: SyncProvider): Promise<RecentBookEntry[]> {
    const raw = await provider.readSyncFile(RECENT_BOOKS_PATH);
    if (!raw) {
      await putPersistedSyncRecent([]);
      return [];
    }
    await this.writeLocalCacheBytes(SYNC_CACHE_RECENT_KEY, raw);
    const parsed = decodeJsonUtf8<RecentBookEntry[] | RemoteRecentFile>(raw);
    const items = Array.isArray(parsed)
      ? parsed
      : Array.isArray(parsed?.items)
        ? parsed.items
        : [];
    const normalized = items.map(normalizeRecentEntry);
    await putPersistedSyncRecent(normalized);
    return normalized;
  }

  async writeRemoteRecent(provider: SyncProvider, items: RecentBookEntry[]): Promise<void> {
    const sorted = items
      .map(normalizeRecentEntry)
      .sort((a, b) => b.lastOpenedAt - a.lastOpenedAt);
    await putPersistedSyncRecent(sorted);
    const payload: RemoteRecentFile = {
      updatedAt: this.now(),
      items: sorted,
    };
    const encoded = encodeJsonUtf8(payload);
    await this.writeLocalCacheBytes(SYNC_CACHE_RECENT_KEY, encoded);
    await provider.writeSyncFile(RECENT_BOOKS_PATH, encoded, 'application/json');
  }

  async getCachedOrLoadRecent(): Promise<RecentBookEntry[]> {
    try {
      const persisted = await getPersistedSyncRecent();
      if (persisted.length > 0) {
        return persisted.map(normalizeRecentEntry);
      }
    } catch {
      // Fall back to byte cache below.
    }
    const cachedRaw = await this.readLocalCacheBytes(SYNC_CACHE_RECENT_KEY);
    if (cachedRaw) {
      try {
        const parsed = decodeJsonUtf8<RecentBookEntry[] | RemoteRecentFile>(cachedRaw);
        const items = Array.isArray(parsed)
          ? parsed
          : Array.isArray(parsed?.items)
            ? parsed.items
            : [];
        if (items.length > 0) {
          const normalized = items.map(normalizeRecentEntry);
          await putPersistedSyncRecent(normalized).catch(() => {});
          return normalized;
        }
      } catch {
        // Ignore malformed local cache.
      }
    }
    const provider = this.getSyncProvider();
    if (provider && this.isOnline() && (await provider.isAuthenticated().catch(() => false))) {
      try {
        return await this.readRemoteRecent(provider);
      } catch {
        return [];
      }
    }
    return [];
  }

  async readRemoteBookState(
    provider: SyncProvider,
    bookId: string
  ): Promise<RemoteBookStateFile | null> {
    const raw = await provider.readSyncFile(getBookStateSyncPath(bookId));
    if (!raw) return null;
    return decodeJsonUtf8<RemoteBookStateFile>(raw);
  }

  async writeRemoteBookState(provider: SyncProvider, stateFile: RemoteBookStateFile): Promise<void> {
    await provider.writeSyncFile(
      getBookStateSyncPath(stateFile.bookId),
      encodeJsonUtf8(stateFile),
      'application/json'
    );
  }

  private buildProgressIndexEntry(
    meta: BookMetadata,
    state: BookStateRecord,
    bookId: string,
    contentHash: string
  ): ProgressIndexEntry {
    const providerType = getProviderTypeFromSourceId(meta.sourceId);
    const providerHashes =
      meta.providerHash && providerType ? { [providerType]: meta.providerHash } : undefined;
    const sourceUri = buildCleanSourceUri(meta);

    return {
      bookId,
      contentHash,
      pathSuffix: normalizePathSuffix(sourceUri),
      fileName: normalizeFileName(meta.fileName),
      sourceUri,
      providerHashes,
      format: meta.format,
      title: meta.title || undefined,
      author: meta.authors[0] || undefined,
      p: Math.round(state.percent * 100) / 100,
      t: state.updatedAt,
    };
  }

  private buildRecentEntry(
    meta: BookMetadata,
    state: BookStateRecord,
    bookId: string
  ): RecentBookEntry {
    const cleanRemotePath = extractCleanRemotePath(meta);
    const sourceUri = buildCleanSourceUri(meta);
    return {
      bookId,
      sourceId: meta.sourceId,
      sourceUri,
      relativePath: cleanRemotePath,
      fileName: meta.fileName,
      format: meta.format,
      title: meta.title,
      author: meta.authors[0],
      percent: Math.round(state.percent * 100) / 100,
      lastOpenedAt: Math.max(meta.lastOpenedAt || 0, state.updatedAt || 0),
    };
  }

  private async syncSettingsWithProvider(
    provider: SyncProvider,
    localSettingsDirty: boolean
  ): Promise<void> {
    const remoteRaw = await provider.readSyncFile(SYNC_SETTINGS_PATH);
    const remoteFile = remoteRaw ? decodeJsonUtf8<RemoteSettingsFile>(remoteRaw) : null;
    const localUpdatedAt = getSyncedSettingsUpdatedAt();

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
      return;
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
    this.recordSessionBaseUpdatedAt(meta.pathHash, sessionBaseUpdatedAt);
    if (!this.isOnline()) return { outcome: 'skipped' };

    const provider = this.getSyncProvider();
    if (!provider || !(await provider.isAuthenticated())) {
      return { outcome: 'skipped' };
    }

    const remoteIndex = await this.readRemoteProgressIndex(provider);
    const { bookId, updatedMeta } = await this.resolveBookSyncIdentity(meta, remoteIndex);
    const remoteFile = await this.readRemoteBookState(provider, bookId);
    if (!remoteFile) {
      // Push local opened state up cleanly when this book doesn't exist in cloud `states/` yet.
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
    const remoteState: BookStateRecord = {
      pathHash: updatedMeta.pathHash,
      updatedAt: remoteFile.updatedAt,
      percent: remoteFile.percent,
      anchor: remoteFile.anchor,
      bookmarks: remoteFile.bookmarks,
      syncBookId: bookId,
      perBookOverrides: remoteFile.perBookOverrides,
    };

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

  private async runSyncCycle(options?: {
    forcePull?: boolean;
    fullPush?: boolean;
  }): Promise<SyncCycleResult> {
    const queue = await listSyncQueue();
    const provider = this.getSyncProvider();
    const forcePull = Boolean(options?.forcePull || options?.fullPush);
    const shouldFullPush = Boolean(
      options?.fullPush || (options?.forcePull && this.status.lastSyncAt === null)
    );

    if (!provider) {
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
      this.updateStatus({ pendingCount: queue.length, lastOutcome: 'offline' });
      return {
        outcome: 'offline',
        lastSyncAt: this.status.lastSyncAt,
        syncedBooks: 0,
        pulledBooks: 0,
        conflicts: 0,
      };
    }

    if (queue.length === 0 && !forcePull && !shouldFullPush) {
      return {
        outcome: 'noop-clean',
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
      this.updateStatus({ pendingCount: queue.length, lastOutcome: 'unauthenticated' });
      return {
        outcome: 'unauthenticated',
        lastSyncAt: this.status.lastSyncAt,
        syncedBooks: 0,
        pulledBooks: 0,
        conflicts: 0,
      };
    }

    this.updateStatus({ isSyncing: true, pendingCount: queue.length, lastError: undefined });

    try {
      const dirtyBookPathHashes = new Set<string>();
      const completedItemIds: number[] = [];
      let settingsDirty = false;
      let recentDirty = false;

      for (const item of queue) {
        if (item.type === QUEUE_TYPE_BOOK_STATE && item.pathHash) {
          dirtyBookPathHashes.add(item.pathHash);
        } else if (item.type === QUEUE_TYPE_SETTINGS) {
          settingsDirty = true;
        } else if (item.type === QUEUE_TYPE_RECENT) {
          recentDirty = true;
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
          recentDirty = true;
        }
      }

      let prevIndexIds = new Set<string>();
      let prevRecentIds = new Set<string>();
      if (forcePull) {
        const [cachedIdxBytes, cachedRecentBytes] = await Promise.all([
          this.readLocalCacheBytes(SYNC_CACHE_PROGRESS_KEY),
          this.readLocalCacheBytes(SYNC_CACHE_RECENT_KEY),
        ]);
        if (cachedIdxBytes) {
          try {
            const parsed = await decodeJsonGzip<
              ProgressIndexEntry[] | { entries?: ProgressIndexEntry[] }
            >(cachedIdxBytes, this.compute);
            const list = Array.isArray(parsed)
              ? parsed
              : Array.isArray(parsed?.entries)
                ? parsed.entries
                : [];
            prevIndexIds = new Set(list.map((entry) => entry.bookId));
          } catch {
            // Ignore malformed local index cache.
          }
        }
        if (cachedRecentBytes) {
          try {
            const decodedRecent = decodeJsonUtf8<RecentBookEntry[] | RemoteRecentFile>(
              cachedRecentBytes
            );
            const items = Array.isArray(decodedRecent)
              ? decodedRecent
              : Array.isArray(decodedRecent?.items)
                ? decodedRecent.items
                : [];
            prevRecentIds = new Set(items.map((entry) => entry.bookId));
          } catch {
            // Ignore malformed local recent cache.
          }
        }
      }

      const [remoteIndexBundle, remoteRecentRaw, localTombstones] = await Promise.all([
        this.readRemoteProgressIndexBundle(provider),
        forcePull || dirtyBookPathHashes.size > 0 || recentDirty
          ? this.readRemoteRecent(provider)
          : Promise.resolve<RecentBookEntry[]>([]),
        getPersistedTombstones(),
      ]);

      const remoteTombstones = remoteIndexBundle.tombstones;
      const mergedTombstones = mergeTombstones(localTombstones, remoteTombstones);

      const indexMap = new Map<string, ProgressIndexEntry>();
      for (const entry of remoteIndexBundle.entries) {
        indexMap.set(entry.bookId, entry);
      }

      const recentMap = new Map<string, RecentBookEntry>();
      for (const entry of remoteRecentRaw) {
        recentMap.set(entry.bookId, entry);
      }

      let indexChanged = !areTombstonesEqual(mergedTombstones, remoteTombstones);
      let recentChanged = false;
      let deletedLocally = false;
      let syncedBooks = 0;
      let conflicts = 0;
      const pushedBookIds = new Set<string>();
      const pulledBookIds = new Set<string>();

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
            if (recentMap.delete(bookId)) recentChanged = true;
            deletedLocally = true;
            completedItemIds.push(...queueItemsForBook.map((q) => q.id));
            continue;
          }
        }

        const existingRemote = await this.readRemoteBookState(provider, bookId);
        const sessionBase = this.sessionBaseMap.get(pathHash) ?? 0;

        if (existingRemote) {
          const remoteAsRecord: BookStateRecord = {
            pathHash,
            updatedAt: existingRemote.updatedAt,
            percent: existingRemote.percent,
            anchor: existingRemote.anchor,
            bookmarks: existingRemote.bookmarks,
            syncBookId: bookId,
            perBookOverrides: existingRemote.perBookOverrides,
          };

          if (shouldFullPush && (preExistingBookHashes.has(pathHash) || sessionBase === 0)) {
            if (remoteAsRecord.updatedAt > localState.updatedAt) {
              await putBookState(remoteAsRecord);
              this.recordSessionBaseUpdatedAt(pathHash, remoteAsRecord.updatedAt);
              this.emitRemoteStateAdopted(remoteAsRecord);
              pulledBookIds.add(bookId);
              if (!indexMap.has(bookId)) {
                indexMap.set(
                  bookId,
                  this.buildProgressIndexEntry(updatedMeta, remoteAsRecord, bookId, contentHash)
                );
                indexChanged = true;
              }
              if (!recentMap.has(bookId)) {
                recentMap.set(bookId, this.buildRecentEntry(updatedMeta, remoteAsRecord, bookId));
                recentChanged = true;
              }
              completedItemIds.push(...queueItemsForBook.map((q) => q.id));
              continue;
            }
            if (remoteAsRecord.updatedAt === localState.updatedAt) {
              this.recordSessionBaseUpdatedAt(pathHash, remoteAsRecord.updatedAt);
              if (!indexMap.has(bookId)) {
                indexMap.set(
                  bookId,
                  this.buildProgressIndexEntry(updatedMeta, localState, bookId, contentHash)
                );
                indexChanged = true;
              }
              if (!recentMap.has(bookId)) {
                recentMap.set(bookId, this.buildRecentEntry(updatedMeta, localState, bookId));
                recentChanged = true;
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
        const remoteStatePayload: RemoteBookStateFile = {
          bookId,
          updatedAt: localState.updatedAt,
          percent: localState.percent,
          anchor: localState.anchor,
          bookmarks: localState.bookmarks,
          perBookOverrides: localState.perBookOverrides,
          contentHash: idxEntry.contentHash || undefined,
          pathSuffix: idxEntry.pathSuffix,
          fileName: idxEntry.fileName,
          sourceUri: idxEntry.sourceUri,
          providerHashes: idxEntry.providerHashes,
          title: idxEntry.title,
          author: idxEntry.author,
        };
        await this.writeRemoteBookState(provider, remoteStatePayload);

        if (localState.syncBookId !== bookId) {
          await putBookState({ ...localState, syncBookId: bookId });
        }
        this.recordSessionBaseUpdatedAt(pathHash, localState.updatedAt);

        indexMap.set(bookId, idxEntry);
        indexChanged = true;

        recentMap.set(bookId, this.buildRecentEntry(updatedMeta, localState, bookId));
        recentChanged = true;

        pushedBookIds.add(bookId);
        syncedBooks += 1;
        completedItemIds.push(...queueItemsForBook.map((q) => q.id));
      }

      if (recentDirty && dirtyBookPathHashes.size === 0) {
        // Rebuild/merge recent list from local opened books when queued directly.
        const [books, states] = await Promise.all([listBooks(), listBookStates()]);
        const stateByHash = new Map(states.map((s) => [s.pathHash, s]));
        for (const meta of books) {
          const st = stateByHash.get(meta.pathHash);
          if (!st) continue;
          const { bookId, updatedMeta } = await this.resolveBookSyncIdentity(
            meta,
            Array.from(indexMap.values())
          );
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
          recentMap.set(bookId, this.buildRecentEntry(updatedMeta, st, bookId));
          recentChanged = true;
        }
      }

      // Propagate tombstones across non-dirty local books, indexMap, and recentMap (or prune if re-opened).
      if (Object.keys(mergedTombstones).length > 0) {
        for (const [bookId, tombAt] of Object.entries({ ...mergedTombstones })) {
          const idxEntry = indexMap.get(bookId);
          const recEntry = recentMap.get(bookId);
          const remoteTs = Math.max(idxEntry?.t ?? 0, recEntry?.lastOpenedAt ?? 0);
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
          }
          if (recEntry) {
            recentMap.delete(bookId);
            recentChanged = true;
          }
          if (remoteTombstones[bookId] === undefined) {
            await provider.deleteSyncFile(getBookStateSyncPath(bookId)).catch(() => {});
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

      await putPersistedTombstones(mergedTombstones);
      await putPersistedProgressIndex(Array.from(indexMap.values()));
      if (forcePull || recentChanged || deletedLocally) {
        const sortedRecent = Array.from(recentMap.values())
          .map(normalizeRecentEntry)
          .sort((a, b) => b.lastOpenedAt - a.lastOpenedAt);
        await putPersistedSyncRecent(sortedRecent);
      }

      if (forcePull) {
        for (const entry of recentMap.values()) {
          if (!prevRecentIds.has(entry.bookId) && !pushedBookIds.has(entry.bookId)) {
            pulledBookIds.add(entry.bookId);
          }
        }
        for (const entry of indexMap.values()) {
          if (!prevIndexIds.has(entry.bookId) && !pushedBookIds.has(entry.bookId)) {
            pulledBookIds.add(entry.bookId);
          }
        }
      }

      if (indexChanged) {
        await this.writeRemoteProgressIndex(
          provider,
          Array.from(indexMap.values()),
          mergedTombstones
        );
      }
      if (recentChanged) {
        await this.writeRemoteRecent(provider, Array.from(recentMap.values()));
      }
      if (recentDirty) {
        for (const q of queue) {
          if (q.type === QUEUE_TYPE_RECENT && q.id !== undefined) {
            completedItemIds.push(q.id);
          }
        }
      }

      await this.syncSettingsWithProvider(provider, settingsDirty);
      if (settingsDirty) {
        for (const q of queue) {
          if (q.type === QUEUE_TYPE_SETTINGS && q.id !== undefined) {
            completedItemIds.push(q.id);
          }
        }
      }

      await deleteSyncQueueItems(completedItemIds);
      const remainingQueue = await listSyncQueue();
      const finishedAt = this.now();
      this.lastBackgroundPullAt = finishedAt;
      writePersistedLastSyncAt(finishedAt);

      this.updateStatus({
        isSyncing: false,
        lastSyncAt: finishedAt,
        pendingCount: remainingQueue.length,
        lastOutcome: 'synced',
      });

      if (
        forcePull ||
        syncedBooks > 0 ||
        pulledBookIds.size > 0 ||
        indexChanged ||
        recentChanged ||
        deletedLocally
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
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const remainingQueue = await listSyncQueue();
      const offlineLike = !this.isOnline() || isNetworkOrOfflineError(err);
      const outcome: SyncOutcome = offlineLike ? 'offline' : 'error';
      if (!offlineLike) {
        console.error('[CloudSyncEngine] Cloud sync failed:', err);
      }
      this.updateStatus({
        isSyncing: false,
        pendingCount: remainingQueue.length,
        lastOutcome: outcome,
        lastError: offlineLike ? undefined : msg,
      });
      return {
        outcome,
        lastSyncAt: this.status.lastSyncAt,
        syncedBooks: 0,
        pulledBooks: 0,
        conflicts: 0,
        error: offlineLike ? undefined : msg,
      };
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
    const updatedMeta: BookMetadata = {
      ...reparsed,
      sourceId: book.sourceId,
      sourceUri: book.sourceUri,
      syncBookId: book.syncBookId,
      contentHash: newContentHash,
      providerHash: remoteMeta.providerHash,
      remoteEtag: remoteMeta.eTag,
      remoteSize: remoteMeta.size,
      remoteMtime: remoteMeta.mtime,
    };
    await putBookMetadata(updatedMeta);

    const savedState = await getBookState(updatedMeta.pathHash);
    let updatedState = savedState;
    if (savedState?.anchor) {
      const resolvedChapter = resolveChapterIndexForAnchor(updatedMeta, savedState.anchor);
      if (resolvedChapter !== savedState.anchor.chapterIndex) {
        updatedState = {
          ...savedState,
          anchor: {
            ...savedState.anchor,
            chapterIndex: resolvedChapter,
          },
        };
        await putBookState(updatedState);
      }
    }

    await this.markBookStateDirty(updatedMeta.pathHash);
    this.emitRemoteBookUpdated(updatedMeta, updatedState);
    return { status: 'updated', metadata: updatedMeta, state: updatedState };
  }

  /**
   * Manual per-source catalog generator (`catalog-<sourceId>.json.gz`).
   * MUST only be invoked explicitly on user "Refresh Catalog" action — never automatically.
   */
  async refreshSourceCatalog(
    sourceProvider: BookSourceProvider,
    options?: {
      startPath?: string;
      signal?: AbortSignal;
      onProgress?: (progress: { scannedFolders: number; foundBooks: number }) => void;
    }
  ): Promise<SourceCatalogFile> {
    if (!(await sourceProvider.isAuthenticated())) {
      throw new Error(`Book source "${sourceProvider.displayName}" is not authenticated`);
    }

    const queue: string[] = [options?.startPath ?? ''];
    const visited = new Set<string>();
    const entries: CatalogFileEntry[] = [];
    let scannedFolders = 0;

    while (queue.length > 0) {
      if (options?.signal?.aborted) {
        throw new Error('Catalog refresh cancelled');
      }
      const folderPath = queue.shift()!;
      const normKey = folderPath.toLowerCase();
      if (visited.has(normKey)) continue;
      visited.add(normKey);

      const children = await sourceProvider.listDirectory(folderPath);
      scannedFolders += 1;

      for (const child of children) {
        if (child.isFolder) {
          queue.push(child.relativePath);
        } else if (isSupportedCatalogFileName(child.name)) {
          entries.push({
            id: child.id,
            name: child.name,
            relativePath: child.relativePath,
            size: child.size,
            mtime: child.mtime,
            eTag: child.eTag,
            providerHash: child.providerHash,
          });
        }
      }

      options?.onProgress?.({ scannedFolders, foundBooks: entries.length });
    }

    entries.sort((a, b) => a.relativePath.localeCompare(b.relativePath));
    const catalog: SourceCatalogFile = {
      sourceId: sourceProvider.sourceId,
      providerType: sourceProvider.providerType,
      generatedAt: this.now(),
      entries,
    };

    const gz = await encodeJsonGzip(catalog, this.compute);
    await this.writeLocalCacheBytes(getCatalogCacheKey(sourceProvider.sourceId), gz);

    const syncProvider = this.getSyncProvider();
    if (syncProvider && (await syncProvider.isAuthenticated())) {
      await syncProvider.writeSyncFile(
        getCatalogSyncPath(sourceProvider.sourceId),
        gz,
        'application/gzip'
      );
    }

    return catalog;
  }

  /**
   * Reads a previously cached `catalog-<sourceId>.json.gz` (from local store first, or from
   * active `SyncProvider` if online). Returns null if Refresh Catalog has never been run.
   */
  async readCachedSourceCatalog(sourceId: string): Promise<SourceCatalogFile | null> {
    const cacheKey = getCatalogCacheKey(sourceId);
    const localBytes = await this.readLocalCacheBytes(cacheKey);
    if (localBytes) {
      try {
        return await decodeJsonGzip<SourceCatalogFile>(localBytes, this.compute);
      } catch {
        // Fall through to remote fetch if local copy is corrupted.
      }
    }

    const syncProvider = this.getSyncProvider();
    if (!syncProvider || !this.isOnline() || !(await syncProvider.isAuthenticated().catch(() => false))) {
      return null;
    }

    const remoteBytes = await syncProvider.readSyncFile(getCatalogSyncPath(sourceId));
    if (!remoteBytes) return null;
    await this.writeLocalCacheBytes(cacheKey, remoteBytes);
    return decodeJsonGzip<SourceCatalogFile>(remoteBytes, this.compute);
  }

  /**
   * Removes a book from reading history (`progress-index`, `recent.json`, and local `states`)
   * without touching the remote book file on cloud storage, recording a deletion tombstone so
   * stale offline devices propagate the deletion instead of resurrecting the book.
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

    const matchesRecent = (entry: RecentBookEntry) =>
      (targetBookId && entry.bookId === targetBookId) ||
      (targetUri && entry.sourceUri === targetUri);

    const deletedBookIds = new Set<string>();
    if (targetBookId) {
      deletedBookIds.add(targetBookId);
    }

    // Update local cached index & recent cleanly right away.
    const localIdx = await this.getCachedOrLoadProgressIndex();
    const nextIdx: ProgressIndexEntry[] = [];
    for (const entry of localIdx) {
      if (matchesIndex(entry)) {
        deletedBookIds.add(entry.bookId);
      } else {
        nextIdx.push(entry);
      }
    }
    if (nextIdx.length !== localIdx.length) {
      this.cachedProgressIndex = nextIdx;
      await putPersistedProgressIndex(nextIdx);
      await this.writeLocalCacheBytes(
        SYNC_CACHE_PROGRESS_KEY,
        await encodeJsonGzip(nextIdx, this.compute)
      );
    }

    const localRecent = await this.getCachedOrLoadRecent();
    const nextRecent: RecentBookEntry[] = [];
    for (const entry of localRecent) {
      if (matchesRecent(entry) || deletedBookIds.has(entry.bookId)) {
        deletedBookIds.add(entry.bookId);
      } else {
        nextRecent.push(entry);
      }
    }
    if (nextRecent.length !== localRecent.length) {
      await putPersistedSyncRecent(nextRecent);
      await this.writeLocalCacheBytes(
        SYNC_CACHE_RECENT_KEY,
        encodeJsonUtf8({ updatedAt: this.now(), items: nextRecent })
      );
    }

    if (params.pathHash && deletedBookIds.size === 0) {
      const localMeta = await getBookMetadata(params.pathHash);
      if (localMeta) {
        const id = localMeta.syncBookId ?? `bk_${(localMeta.contentHash || localMeta.pathHash).slice(0, 24)}`;
        deletedBookIds.add(id);
      }
    }

    const deletedAt = this.now();
    const tombstones = await getPersistedTombstones();
    for (const id of deletedBookIds) {
      tombstones[id] = Math.max(tombstones[id] ?? 0, deletedAt);
    }
    await putPersistedTombstones(tombstones);
    this.emitSyncUpdated({ reason: 'history-removed', pulledBooks: 0, syncedBooks: 0 });

    // Best-effort sync deletion to cloud (never touches actual remote book binary!).
    const provider = this.getSyncProvider();
    let remoteSynced = false;
    if (provider && this.isOnline() && (await provider.isAuthenticated().catch(() => false))) {
      try {
        const remoteBundle = await this.readRemoteProgressIndexBundle(provider);
        const filteredIdx = remoteBundle.entries.filter(
          (e) => !matchesIndex(e) && !deletedBookIds.has(e.bookId)
        );
        const mergedTombstones = mergeTombstones(remoteBundle.tombstones, tombstones);
        if (
          filteredIdx.length !== remoteBundle.entries.length ||
          !areTombstonesEqual(mergedTombstones, remoteBundle.tombstones)
        ) {
          await this.writeRemoteProgressIndex(provider, filteredIdx, mergedTombstones);
        } else {
          await putPersistedTombstones(mergedTombstones);
        }

        const remoteRecent = await this.readRemoteRecent(provider);
        const filteredRecent = remoteRecent.filter(
          (e) => !matchesRecent(e) && !deletedBookIds.has(e.bookId)
        );
        if (filteredRecent.length !== remoteRecent.length) {
          await this.writeRemoteRecent(provider, filteredRecent);
        }

        for (const id of deletedBookIds) {
          await provider.deleteSyncFile(getBookStateSyncPath(id));
        }
        remoteSynced = true;
      } catch {
        // Offline / transient network errors shouldn't block local history removal.
      }
    }

    if (!remoteSynced && deletedBookIds.size > 0) {
      await this.markRecentDirty();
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
    const [localBooks, localIdx, localRecent] = await Promise.all([
      listBooks(),
      this.getCachedOrLoadProgressIndex(),
      this.getCachedOrLoadRecent(),
    ]);

    const protectedBookIds = new Set<string>();
    for (const meta of localBooks) {
      if (meta.isPinned && meta.syncBookId) {
        protectedBookIds.add(meta.syncBookId);
      }
    }

    const removedIds = new Set<string>();
    const nextIdx: ProgressIndexEntry[] = [];
    for (const entry of localIdx) {
      if (!protectedBookIds.has(entry.bookId) && entry.t > 0 && entry.t < cutoff) {
        removedIds.add(entry.bookId);
      } else {
        nextIdx.push(entry);
      }
    }

    const nextRecent: RecentBookEntry[] = [];
    for (const entry of localRecent) {
      if (
        removedIds.has(entry.bookId) ||
        (!protectedBookIds.has(entry.bookId) &&
          entry.lastOpenedAt > 0 &&
          entry.lastOpenedAt < cutoff)
      ) {
        removedIds.add(entry.bookId);
      } else {
        nextRecent.push(entry);
      }
    }

    if (removedIds.size === 0) {
      return { removedCount: 0 };
    }

    // Also remove any unpinned cached local copy corresponding to pruned history entries
    for (const meta of localBooks) {
      if (meta.isPinned) continue;
      const fallbackId = meta.syncBookId ?? `bk_${(meta.contentHash || meta.pathHash).slice(0, 24)}`;
      if (removedIds.has(fallbackId)) {
        if (meta.opfsKey) {
          await this.fileStore.deleteFile(meta.opfsKey).catch(() => {});
        }
        await deleteBookContentData(meta.pathHash);
        await deleteBookState(meta.pathHash);
      }
    }

    this.cachedProgressIndex = nextIdx;
    await putPersistedProgressIndex(nextIdx);
    await putPersistedSyncRecent(nextRecent);

    const tombstones = await getPersistedTombstones();
    for (const id of removedIds) {
      tombstones[id] = Math.max(tombstones[id] ?? 0, now);
    }
    await putPersistedTombstones(tombstones);
    this.emitSyncUpdated({ reason: 'history-removed', pulledBooks: 0, syncedBooks: 0 });

    const provider = this.getSyncProvider();
    let syncedRemote = false;
    if (provider && this.isOnline() && (await provider.isAuthenticated().catch(() => false))) {
      try {
        const remoteBundle = await this.readRemoteProgressIndexBundle(provider);
        const mergedTombstones = mergeTombstones(remoteBundle.tombstones, tombstones);
        const filteredRemoteIdx = remoteBundle.entries.filter((e) => !removedIds.has(e.bookId));
        await this.writeRemoteProgressIndex(provider, filteredRemoteIdx, mergedTombstones);

        const remoteRecent = await this.readRemoteRecent(provider);
        const filteredRemoteRecent = remoteRecent.filter((e) => !removedIds.has(e.bookId));
        if (filteredRemoteRecent.length !== remoteRecent.length) {
          await this.writeRemoteRecent(provider, filteredRemoteRecent);
        }
        for (const id of removedIds) {
          await provider.deleteSyncFile(getBookStateSyncPath(id));
        }
        syncedRemote = true;
      } catch {
        // Offline / transient network errors shouldn't discard local pruning.
      }
    }
    if (!syncedRemote) {
      await this.markRecentDirty();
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
    this.lastBackgroundPullAt = 0;
    writePersistedLastSyncAt(null);
    await clearSyncQueue();
    await clearPersistedSyncCache();
    this.updateStatus({ pendingCount: 0, lastSyncAt: null, lastError: undefined });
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
