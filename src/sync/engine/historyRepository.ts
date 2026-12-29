import type { HeavyComputeAdapter, LocalFileStore } from '@/platform/types';
import { getFolioDB, getPersistedTombstones } from '@/storage/db';
import { CloudStorageError } from '@/storage/errors';
import type { SyncProvider } from '@/storage/providers';
import { mergeProgressMetadata, type ProgressIndexEntry } from '../bookIdentity';
import { mergeBookmarks } from '../conflictResolution';
import { editLocalHistory, sortProgressIndexEntries, type HistorySnapshot } from '../localHistory';
import {
  decodeJsonGzip,
  encodeJsonGzip,
  PROGRESS_INDEX_PATH,
  supportsVersionedWrites,
  type DeletionTombstones,
  type RemoteProgressIndexFile,
} from './files';
import {
  applyHistoryTombstones,
  mergeProgressEntry,
  parseProgressIndexPayload,
} from './historyEntries';

const SYNC_CACHE_PROGRESS_KEY = '__sync_cache_progress-index.json.gz';

export class SyncHistoryRepository {
  cachedProgressIndex: ProgressIndexEntry[] | null = null;

  constructor(
    private readonly getFileStore: () => LocalFileStore,
    private readonly getCompute: () => HeavyComputeAdapter,
    private readonly getSyncProvider: () => SyncProvider | null,
    private readonly isOnline: () => boolean
  ) {}

  private async readLocalCacheBytes(key: string): Promise<Uint8Array | null> {
    try {
      const blob = await this.getFileStore().getFile(key);
      if (!blob) return null;
      return new Uint8Array(await blob.arrayBuffer());
    } catch {
      return null;
    }
  }

  private async writeLocalCacheBytes(key: string, bytes: Uint8Array): Promise<void> {
    try {
      await this.getFileStore().writeBytes(key, bytes);
    } catch {
      // Best-effort local sync cache persistence.
    }
  }

  async recordHistoryDeletions(ids: Set<string>, at: number) {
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

  async decodeRemoteHistory(raw: Uint8Array | null): Promise<HistorySnapshot> {
    if (!raw) {
      return { entries: [], tombstones: {} };
    }
    const parsed = await decodeJsonGzip<
      ProgressIndexEntry[] | { entries?: ProgressIndexEntry[]; tombstones?: unknown }
    >(raw, this.getCompute());
    return parseProgressIndexPayload(parsed);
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
    const compressed = await encodeJsonGzip(payload, this.getCompute());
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
          await decodeJsonGzip<RemoteProgressIndexFile | ProgressIndexEntry[]>(
            data,
            this.getCompute()
          )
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
  async commitHistory(before: HistorySnapshot, acknowledged: HistorySnapshot) {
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
                    ...mergeProgressMetadata(entry, ack),
                  }
                : entry
          );
        }
        initial.delete(entry.bookId);
      }
      for (const id of initial.keys()) entries.delete(id);
      applyHistoryTombstones(entries, tombstones);
      return { entries: sortProgressIndexEntries([...entries.values()]), tombstones };
    });
    this.cachedProgressIndex = committed.entries;
    await this.persistLocalSnapshotBackup(committed.entries, committed.tombstones);
    return committed;
  }

  private async persistLocalSnapshotBackup(
    entries: ProgressIndexEntry[],
    tombstones: DeletionTombstones
  ): Promise<void> {
    const payload: ProgressIndexEntry[] | RemoteProgressIndexFile =
      Object.keys(tombstones).length > 0 ? { entries, tombstones } : entries;
    const compressed = await encodeJsonGzip(payload, this.getCompute());
    await this.writeLocalCacheBytes(SYNC_CACHE_PROGRESS_KEY, compressed);
  }

  async getCachedOrLoadProgressIndex(
    readRemoteBundle: (provider: SyncProvider) => Promise<HistorySnapshot>
  ): Promise<ProgressIndexEntry[]> {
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
        >(cachedRaw, this.getCompute());
        const snapshot = parseProgressIndexPayload(parsed);
        return await this.restoreHistory(snapshot).catch(() => snapshot.entries);
      } catch {
        // Ignore corrupt local sync cache and fall back to remote.
      }
    }
    const provider = this.getSyncProvider();
    if (provider && this.isOnline() && (await provider.isAuthenticated().catch(() => false))) {
      try {
        const remote = await readRemoteBundle(provider);
        return await this.restoreHistory(remote);
      } catch {
        return [];
      }
    }
    return [];
  }
}
