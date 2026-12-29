import { CloudStorageError, type CloudErrorCode } from '@/storage/errors';
import { getSyncBackendBaseline, listSyncQueue, readPersistedLastSyncAt } from '@/storage/db';
import type { SyncProvider } from '@/storage/providers';
import {
  decodeJsonUtf8,
  PROGRESS_INDEX_PATH,
  SYNC_SETTINGS_PATH,
  supportsVersionedWrites,
  type RemoteSettingsFile,
} from './files';
import type {
  SyncBackendProbeResult,
  SyncCycleResult,
  SyncEngineStatus,
  SyncOutcome,
} from './contracts';
import type { SyncHistoryRepository } from './historyRepository';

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

export async function probeSyncBackend(
  targetProvider: SyncProvider,
  backendId: string | null,
  isOnline: () => boolean,
  history: SyncHistoryRepository
): Promise<SyncBackendProbeResult> {
  if (!backendId) {
    throw new CloudStorageError({
      code: 'INVALID_PATH',
      providerType: targetProvider.providerType,
      message: 'Missing sync backend identifier',
    });
  }
  if (!isOnline()) {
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
  const remoteBundle = await history.decodeRemoteHistory(remoteHistoryRaw);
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

interface SyncFailureActions {
  isOnline: () => boolean;
  lastSyncAt: () => number | null;
  updateStatus: (patch: Partial<SyncEngineStatus>) => void;
}

export async function handleSyncCycleError(
  actions: SyncFailureActions,
  err: unknown
): Promise<SyncCycleResult> {
  const msg = err instanceof Error ? err.message : String(err);
  const remainingQueue = await listSyncQueue();
  const offlineLike = !actions.isOnline() || isNetworkOrOfflineError(err);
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
  actions.updateStatus({
    isSyncing: false,
    pendingCount: remainingQueue.length,
    lastOutcome: outcome,
    lastError: offlineLike ? undefined : msg,
    lastErrorCode: errorCode,
    lastErrorProvider: errorProvider,
  });
  return {
    outcome,
    lastSyncAt: actions.lastSyncAt(),
    syncedBooks: 0,
    pulledBooks: 0,
    conflicts: 0,
    error: offlineLike ? undefined : msg,
    errorCode,
    errorProvider,
  };
}
export function resolveBackendKey(
  provider: SyncProvider | null,
  explicitBackendId: string | undefined,
  fallbackId: () => string | null | undefined
): string | null {
  if (explicitBackendId?.trim()) return explicitBackendId.trim();
  if (provider?.sourceId?.trim()) return provider.sourceId.trim();
  const fromOpt = fallbackId()?.trim();
  if (fromOpt) return fromOpt;
  if (!provider) return null;
  return `${provider.providerType}:${provider.displayName}`;
}

export async function loadBackendStatus(
  backendId: string | null,
  updateStatus: (patch: Partial<SyncEngineStatus>) => void
): Promise<void> {
  if (!backendId) {
    updateStatus({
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
  updateStatus({
    lastSyncAt: lastSyncAt ?? null,
    lastError: undefined,
    lastErrorCode: undefined,
    lastErrorProvider: undefined,
  });
}
