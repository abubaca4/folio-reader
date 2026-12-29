import { useEffect, useRef, useState } from 'preact/hooks';
import { useI18n } from '@/i18n';
import { formatCloudError } from '@/storage';
import { getCloudSyncEngine } from '@/sync';
import type { ConnectionState, ConnectionStore, DisconnectTarget } from './connectionDialogTypes';

export function useConnectionStatus(
  open: boolean,
  connState: ConnectionState,
  connStore: ConnectionStore
) {
  const [authStatusMap, setAuthStatusMap] = useState<Record<string, boolean>>({});
  useEffect(() => {
    if (!open) return;
    let active = true;
    const providers = connStore.getBookSourceProviders();
    void Promise.all(
      providers.map(
        async (p) => [p.sourceId, await p.isAuthenticated().catch(() => false)] as const
      )
    ).then((pairs) => {
      if (!active) return;
      const next: Record<string, boolean> = {};
      for (const [id, ok] of pairs) {
        next[id] = ok;
      }
      setAuthStatusMap(next);
    });
    return () => {
      active = false;
    };
  }, [open, connState.connections, connStore]);

  return authStatusMap;
}

export function useConnectionToast(onNotify?: (message: string) => void) {
  const [localToast, setLocalToast] = useState<string | null>(null);
  const localToastTimerRef = useRef<number | null>(null);
  const emitToast = (message: string) => {
    if (onNotify) {
      onNotify(message);
      return;
    }
    setLocalToast(message);
    if (localToastTimerRef.current !== null) {
      window.clearTimeout(localToastTimerRef.current);
    }
    localToastTimerRef.current = window.setTimeout(() => {
      setLocalToast(null);
      localToastTimerRef.current = null;
    }, 3200);
  };

  useEffect(() => {
    return () => {
      if (localToastTimerRef.current !== null) {
        window.clearTimeout(localToastTimerRef.current);
      }
    };
  }, []);

  return { emitToast, localToast };
}

export function useDisconnectConnection({
  connState,
  connStore,
  emitToast,
  syncActionBusy,
}: {
  connState: ConnectionState;
  connStore: ConnectionStore;
  emitToast: (message: string) => void;
  syncActionBusy: boolean;
}) {
  const { t } = useI18n();
  const [disconnectTarget, setDisconnectTarget] = useState<DisconnectTarget | null>(null);
  const disconnecting = useRef(false);
  const handleRemoveConnection = async (sourceId: string) => {
    if (syncActionBusy) return;
    const wasActiveSync = connState.activeSyncSourceId === sourceId;
    await connStore.removeConnection(sourceId);
    if (wasActiveSync) {
      await getCloudSyncEngine()?.notifySyncBackendChanged(null);
      emitToast(t('library.syncDisabledKeptLocalToast'));
    }
  };

  const confirmDisconnect = async () => {
    if (!disconnectTarget || disconnecting.current || syncActionBusy) return;
    disconnecting.current = true;
    setDisconnectTarget(null);
    try {
      await handleRemoveConnection(disconnectTarget.sourceId);
    } catch (error) {
      emitToast(formatCloudError(error, t));
    } finally {
      disconnecting.current = false;
    }
  };
  return { disconnectTarget, setDisconnectTarget, confirmDisconnect };
}
