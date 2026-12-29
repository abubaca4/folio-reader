import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import { useI18n } from '@/i18n';
import { formatCloudError, getPersistedProgressIndex, listBooks } from '@/storage';
import {
  getCloudSyncEngine,
  type SyncBackendProbeResult,
  type SyncBackendSwitchStrategy,
} from '@/sync';
import type { ConnectionState, ConnectionStore } from './connectionDialogTypes';

interface PendingSwitchDialogState {
  targetId: string;
  probe: SyncBackendProbeResult;
  mode: 'empty-remote' | 'populated-remote';
}

async function hasLocalBookHistory(): Promise<boolean> {
  try {
    const idx = await getPersistedProgressIndex();
    if (idx.length > 0) return true;
    const books = await listBooks();
    if (books.some((b) => b.lastOpenedAt > 0 || Boolean(b.syncBookId))) return true;
  } catch {
    // Best-effort IDB probe.
  }
  return false;
}

export function useSyncBackendSwitch(
  connState: ConnectionState,
  connStore: ConnectionStore,
  emitToast: (message: string) => void
) {
  const syncSelectRef = useRef<HTMLSelectElement>(null);
  const [pendingSwitch, setPendingSwitch] = useState<PendingSwitchDialogState | null>(null);
  const [syncActionBusy, setSyncActionBusy] = useState(false);
  const cancelPendingSwitch = useCallback(() => {
    setPendingSwitch(null);
    if (syncSelectRef.current) {
      syncSelectRef.current.value = connState.activeSyncSourceId ?? '';
    }
  }, [connState.activeSyncSourceId]);

  useEffect(() => {
    if (!pendingSwitch && syncSelectRef.current) {
      syncSelectRef.current.value = connState.activeSyncSourceId ?? '';
    }
  }, [connState.activeSyncSourceId, pendingSwitch]);

  const executeSwitch = useSyncSwitchExecution(connStore, setPendingSwitch, emitToast);
  const handleRequestSyncBackendChange = useSyncSwitchRequest({
    connState,
    connStore,
    emitToast,
    syncActionBusy,
    syncSelectRef,
    executeSwitch,
    setPendingSwitch,
    setSyncActionBusy,
  });
  const { t } = useI18n();
  const handleConfirmPendingSwitch = async (strategy: SyncBackendSwitchStrategy) => {
    if (!pendingSwitch || syncActionBusy) return;
    setSyncActionBusy(true);
    try {
      await executeSwitch(pendingSwitch.targetId, strategy, pendingSwitch.probe);
    } catch (err) {
      emitToast(formatCloudError(err, t));
    } finally {
      setSyncActionBusy(false);
    }
  };

  return {
    pendingSwitch,
    setPendingSwitch,
    syncActionBusy,
    setSyncActionBusy,
    syncSelectRef,
    cancelPendingSwitch,
    handleRequestSyncBackendChange,
    handleConfirmPendingSwitch,
  };
}

function useSyncSwitchExecution(
  connStore: ConnectionStore,
  setPendingSwitch: (pending: null) => void,
  emitToast: (message: string) => void
) {
  const { t } = useI18n();
  const getSwitchSuccessMessage = (
    strategy: SyncBackendSwitchStrategy,
    targetLabel: string
  ): string => {
    switch (strategy) {
      case 'upload-local':
      case 'use-local':
        return t('library.switchSyncUploadSuccess', { target: targetLabel });
      case 'start-empty':
        return t('library.switchSyncStartEmptySuccess', { target: targetLabel });
      case 'merge':
      case 'merge-upload':
        return t('library.switchSyncMergeSuccess', { target: targetLabel });
      case 'use-cloud':
      case 'load-remote-only':
        return t('library.switchSyncLoadSuccess', { target: targetLabel });
    }
  };

  const executeSwitch = async (
    targetId: string,
    strategy: SyncBackendSwitchStrategy,
    preloadedProbe?: SyncBackendProbeResult
  ) => {
    const targetConn = connStore.getConnection(targetId);
    const targetLabel = targetConn?.displayName ?? targetId;
    const engine = getCloudSyncEngine();
    const targetProvider = connStore.getSyncProvider(targetId);

    if (!engine || !targetProvider) {
      connStore.setActiveSyncSourceId(targetId);
      setPendingSwitch(null);
      return;
    }

    const res = await engine.switchSyncBackend(targetProvider, strategy, {
      backendId: targetId,
      preloadedProbe,
    });
    if (res.outcome === 'synced') {
      connStore.setActiveSyncSourceId(targetId);
      setPendingSwitch(null);
      emitToast(getSwitchSuccessMessage(strategy, targetLabel));
    } else if (res.outcome === 'offline') {
      emitToast(t('library.syncOfflineToast'));
    } else {
      emitToast(formatCloudError(res, t));
    }
  };

  return executeSwitch;
}

function useSyncSwitchRequest({
  connState,
  connStore,
  emitToast,
  syncActionBusy,
  syncSelectRef,
  executeSwitch,
  setPendingSwitch,
  setSyncActionBusy,
}: {
  connState: ConnectionState;
  connStore: ConnectionStore;
  emitToast: (message: string) => void;
  syncActionBusy: boolean;
  syncSelectRef: { current: HTMLSelectElement | null };
  executeSwitch: ReturnType<typeof useSyncSwitchExecution>;
  setPendingSwitch: (pending: PendingSwitchDialogState) => void;
  setSyncActionBusy: (busy: boolean) => void;
}) {
  const { t } = useI18n();
  const handleRequestSyncBackendChange = async (nextSourceId: string | null) => {
    const currentId = connState.activeSyncSourceId ?? null;
    if (nextSourceId === currentId || syncActionBusy) return;

    if (!nextSourceId) {
      connStore.setActiveSyncSourceId(null);
      await getCloudSyncEngine()?.notifySyncBackendChanged(null);
      emitToast(t('library.syncDisabledKeptLocalToast'));
      return;
    }

    // Hold previous selection while probing target backend
    if (syncSelectRef.current) {
      syncSelectRef.current.value = currentId ?? '';
    }

    const engine = getCloudSyncEngine();
    const targetProvider = connStore.getSyncProvider(nextSourceId);
    if (!engine || !targetProvider) {
      connStore.setActiveSyncSourceId(nextSourceId);
      return;
    }

    setSyncActionBusy(true);
    try {
      const probe = await engine.probeSyncBackend(targetProvider, nextSourceId);
      const hasLocal = await hasLocalBookHistory();

      if (!hasLocal) {
        await executeSwitch(nextSourceId, 'use-cloud', probe);
        return;
      }

      setPendingSwitch({
        targetId: nextSourceId,
        probe,
        mode: probe.hasRemoteData ? 'populated-remote' : 'empty-remote',
      });
    } catch (err) {
      if (syncSelectRef.current) {
        syncSelectRef.current.value = currentId ?? '';
      }
      emitToast(formatCloudError(err, t));
    } finally {
      setSyncActionBusy(false);
    }
  };

  return handleRequestSyncBackendChange;
}
