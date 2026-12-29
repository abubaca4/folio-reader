import { useI18n } from '@/i18n';
import { useCloudConnections, useReaderSettings } from '@/storage';

import type { ComponentChildren } from 'preact';
import { CloudConnectionList } from './connections/CloudConnectionList';
import { ConnectionDisconnectConfirmation } from './connections/ConnectionDisconnectConfirmation';
import { ConnectionFormPanel } from './connections/ConnectionFormPanel';
import { SyncBackendSwitchDialog } from './connections/SyncBackendSwitchDialog';
import {
  useConnectionEditors,
  useConnectionModalDismissal,
} from './connections/useConnectionEditors';
import {
  useConnectionStatus,
  useConnectionToast,
  useDisconnectConnection,
} from './connections/useConnectionStatus';
import { useSyncBackendSwitch } from './connections/useSyncBackendSwitch';

export interface CloudConnectionsModalProps {
  open: boolean;
  onClose: () => void;
  onNotify?: (message: string) => void;
}

export function CloudConnectionsModal({ open, onClose, onNotify }: CloudConnectionsModalProps) {
  const [connState, connStore] = useCloudConnections();
  const [readerSettings] = useReaderSettings();
  const showAppKeys = readerSettings.showCloudAppKeys;
  const { emitToast, localToast } = useConnectionToast(onNotify);
  const editor = useConnectionEditors(connStore, emitToast);
  const switching = useSyncBackendSwitch(connState, connStore, emitToast);
  const disconnect = useDisconnectConnection({
    connState,
    connStore,
    emitToast,
    syncActionBusy: switching.syncActionBusy,
  });
  useConnectionModalDismissal({ open, onClose, editor, switching, disconnect });
  const authStatusMap = useConnectionStatus(open, connState, connStore);
  if (!open) return null;
  return (
    <ConnectionsDialogFrame
      onClose={onClose}
      oneDriveAuthBusy={editor.oneDrive.oneDriveAuthBusy}
      body={
        editor.viewMode === 'list' ? (
          <CloudConnectionList
            connState={connState}
            authStatusMap={authStatusMap}
            switching={switching}
            openAddConnectionView={editor.openAddConnectionView}
            oneDriveAuthBusy={editor.oneDrive.oneDriveAuthBusy}
            openEditDropboxForm={editor.dropbox.openEditDropboxForm}
            openEditOneDriveForm={editor.oneDrive.openEditOneDriveForm}
            openEditWebDavForm={editor.webDav.openEditWebDavForm}
            setDisconnectTarget={disconnect.setDisconnectTarget}
          />
        ) : (
          <ConnectionFormPanel
            editor={editor}
            connState={connState}
            connStore={connStore}
            emitToast={emitToast}
            authStatusMap={authStatusMap}
            showAppKeys={showAppKeys}
          />
        )
      }
    >
      <SyncBackendSwitchDialog switching={switching} connStore={connStore} />
      <ConnectionDisconnectConfirmation connState={connState} disconnect={disconnect} />
      {!onNotify && localToast && (
        <div class="reader-toast" role="status" data-testid="cloud-conn-toast">
          {localToast}
        </div>
      )}
    </ConnectionsDialogFrame>
  );
}

function ConnectionsDialogFrame({
  onClose,
  oneDriveAuthBusy,
  body,
  children,
}: {
  onClose: () => void;
  oneDriveAuthBusy: boolean;
  body: ComponentChildren;
  children: ComponentChildren;
}) {
  const { t } = useI18n();
  return (
    <div
      class="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={t('library.cloudConnections')}
      data-testid="cloud-connections-modal"
      onClick={(e) => {
        if (!oneDriveAuthBusy && e.target === e.currentTarget) onClose();
      }}
    >
      <div class="modal-dialog card cloud-connections-dialog">
        <div class="modal-header-row">
          <strong>{t('library.cloudConnections')}</strong>
          <button
            type="button"
            class="nav-btn"
            aria-label={t('common.close')}
            disabled={oneDriveAuthBusy}
            onClick={onClose}
          >
            ×
          </button>
        </div>

        <div class="modal-scroll-body" data-testid="drawer-cloud-connections">
          {body}
        </div>
      </div>
      {children}
    </div>
  );
}
