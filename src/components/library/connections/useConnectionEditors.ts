import { useCallback, useEffect, useState } from 'preact/hooks';
import { useOverlayBackHandler } from '@/router/overlayHistory';
import type { ModalViewMode, AddableProviderType, ConnectionStore } from './connectionDialogTypes';
import { useDropboxConnection } from './useDropboxConnection';
import { useOneDriveConnection } from './useOneDriveConnection';
import { useWebDavConnection } from './useWebDavConnection';
import type { useDisconnectConnection } from './useConnectionStatus';
import type { useSyncBackendSwitch } from './useSyncBackendSwitch';

export type ConnectionEditors = ReturnType<typeof useConnectionEditors>;

export function useConnectionEditors(
  connStore: ConnectionStore,
  emitToast: (message: string) => void
) {
  const [viewMode, setViewMode] = useState<ModalViewMode>('list');
  const [selectedProviderType, setSelectedProviderType] = useState<AddableProviderType>('dropbox');
  const [connectError, setConnectError] = useState<string | null>(null);
  const options = { connStore, emitToast, setViewMode, setConnectError };
  const dropbox = useDropboxConnection(options);
  const oneDrive = useOneDriveConnection(options);
  const webDav = useWebDavConnection(options);
  const { resetDropboxDraft, setEditingDropboxId } = dropbox;
  const { resetOneDriveDraft } = oneDrive;
  const { resetWebDavDraft, setEditingWebDavId, setWdError, setWdTestSuccess } = webDav;

  const backToList = useCallback(() => {
    setViewMode('list');
    setEditingWebDavId(null);
    setEditingDropboxId(null);
  }, [setEditingWebDavId, setEditingDropboxId]);

  const resetEditorOnClose = useCallback(() => {
    backToList();
    setConnectError(null);
    setWdError(null);
    setWdTestSuccess(null);
  }, [backToList, setWdError, setWdTestSuccess]);

  const openAddConnectionView = () => {
    setConnectError(null);
    resetDropboxDraft();
    resetWebDavDraft();
    resetOneDriveDraft();
    setSelectedProviderType('dropbox');
    setViewMode('add');
  };
  return {
    viewMode,
    setViewMode,
    selectedProviderType,
    setSelectedProviderType,
    connectError,
    setConnectError,
    dropbox,
    oneDrive,
    webDav,
    backToList,
    resetEditorOnClose,
    openAddConnectionView,
  };
}

export function useConnectionModalDismissal({
  open,
  onClose,
  editor,
  switching,
  disconnect,
}: {
  open: boolean;
  onClose: () => void;
  editor: ConnectionEditors;
  switching: ReturnType<typeof useSyncBackendSwitch>;
  disconnect: ReturnType<typeof useDisconnectConnection>;
}) {
  const {
    viewMode,
    backToList,
    resetEditorOnClose,
    oneDrive: { oneDriveAuthBusy },
  } = editor;
  const {
    syncActionBusy,
    pendingSwitch,
    setPendingSwitch,
    setSyncActionBusy,
    cancelPendingSwitch,
  } = switching;
  const { disconnectTarget, setDisconnectTarget } = disconnect;
  const dismiss = useCallback(() => {
    if (syncActionBusy || oneDriveAuthBusy) return;
    if (pendingSwitch) cancelPendingSwitch();
    else if (viewMode !== 'list') backToList();
    else onClose();
  }, [
    syncActionBusy,
    oneDriveAuthBusy,
    pendingSwitch,
    cancelPendingSwitch,
    viewMode,
    backToList,
    onClose,
  ]);
  useOverlayBackHandler(open, dismiss);
  useEffect(() => {
    if (!open) {
      resetEditorOnClose();
      setPendingSwitch(null);
      setDisconnectTarget(null);
      setSyncActionBusy(false);
      return;
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !disconnectTarget) {
        e.preventDefault();
        e.stopPropagation();
        dismiss();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [
    open,
    disconnectTarget,
    dismiss,
    resetEditorOnClose,
    setPendingSwitch,
    setDisconnectTarget,
    setSyncActionBusy,
  ]);
}
