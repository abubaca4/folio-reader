import type { HeavyComputeAdapter, LocalFileStore } from '@/platform/types';
import type { CloudErrorCode } from '@/storage/errors';
import type { BookSourceProvider, SyncProvider } from '@/storage/providers';
import type { BookMetadata, BookStateRecord } from '@/types/book';
import type { SyncedReaderSettings } from '@/types/reader';
import type { ProgressIndexEntry } from '../bookIdentity';
import type { DeletionTombstones, RemoteSettingsFile } from './files';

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
