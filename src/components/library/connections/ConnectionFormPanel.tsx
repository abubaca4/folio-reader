import { BackHistoryIcon } from '@/components/icons';
import { useI18n } from '@/i18n';
import { DropboxAddForm, DropboxEditForm } from './DropboxConnectionForms';
import { OneDriveConnectionForm } from './OneDriveConnectionForm';
import { WebDavConnectionForm } from './WebDavConnectionForm';
import type {
  AddableProviderType,
  ConnectionFormEnvironment,
  ModalViewMode,
} from './connectionDialogTypes';
import type { ConnectionEditors } from './useConnectionEditors';

interface ConnectionFormPanelProps extends ConnectionFormEnvironment {
  editor: ConnectionEditors;
}

export function ConnectionFormPanel(props: ConnectionFormPanelProps) {
  const { editor, showAppKeys, connState, connStore, emitToast, authStatusMap } = props;
  const {
    viewMode,
    backToList,
    setViewMode,
    selectedProviderType,
    dropbox,
    oneDrive,
    webDav,
    connectError,
    setConnectError,
  } = editor;
  const oneDriveEditId = viewMode === 'edit-onedrive' ? oneDrive.editingOneDriveId : null;
  const showWebDavSection =
    viewMode === 'edit-webdav' || (viewMode === 'add' && selectedProviderType === 'webdav');
  const sharedProps = {
    connState,
    connStore,
    emitToast,
    authStatusMap,
    showAppKeys,
    connectError,
    setConnectError,
    setViewMode,
  };
  return (
    <div data-testid="add-connection-panel">
      <ConnectionFormHeader
        viewMode={viewMode}
        oneDriveEditId={oneDriveEditId}
        oneDriveAuthBusy={oneDrive.oneDriveAuthBusy}
        backToList={backToList}
      />
      {viewMode === 'edit-dropbox' && dropbox.editingDropboxId && (
        <DropboxEditForm {...sharedProps} editor={dropbox} />
      )}
      {viewMode === 'add' && <ProviderTypePicker editor={editor} />}
      {viewMode === 'add' && selectedProviderType === 'dropbox' && (
        <DropboxAddForm {...sharedProps} editor={dropbox} />
      )}
      {(oneDriveEditId || (viewMode === 'add' && selectedProviderType === 'onedrive')) && (
        <OneDriveConnectionForm
          {...sharedProps}
          editor={oneDrive}
          oneDriveEditId={oneDriveEditId}
        />
      )}
      {showWebDavSection && <WebDavConnectionForm {...sharedProps} editor={webDav} />}
    </div>
  );
}

function ConnectionFormHeader({
  viewMode,
  oneDriveEditId,
  oneDriveAuthBusy,
  backToList,
}: {
  viewMode: ModalViewMode;
  oneDriveEditId: string | null;
  oneDriveAuthBusy: boolean;
  backToList: () => void;
}) {
  const { t } = useI18n();
  return (
    <div
      style={{
        display: 'flex',
        alignItems: 'center',
        gap: '8px',
        marginBottom: '10px',
      }}
    >
      <button
        type="button"
        class="nav-btn"
        data-testid="conn-back-btn"
        disabled={oneDriveAuthBusy}
        onClick={backToList}
      >
        <BackHistoryIcon className="ui-icon" /> <span>{t('library.back')}</span>
      </button>
      <strong>
        {viewMode === 'edit-webdav'
          ? t('library.editWebdav')
          : viewMode === 'edit-dropbox'
            ? t('library.editDropboxTitle')
            : oneDriveEditId
              ? t('library.editOnedrive')
              : t('library.addConnection')}
      </strong>
    </div>
  );
}

function ProviderTypePicker({ editor }: Pick<ConnectionFormPanelProps, 'editor'>) {
  const { selectedProviderType, setSelectedProviderType, setConnectError, oneDrive, webDav } =
    editor;
  const { oneDriveAuthBusy } = oneDrive;
  const { setWdError, setWdTestSuccess } = webDav;
  const { t } = useI18n();
  return (
    <div class="cloud-conn-card" style={{ marginBottom: '10px' }}>
      <label class="settings-field">
        <span>{t('library.providerTypeLabel')}</span>
        <select
          class="select-control"
          data-testid="add-provider-type-select"
          disabled={oneDriveAuthBusy}
          value={selectedProviderType}
          onChange={(e) => {
            setSelectedProviderType((e.target as HTMLSelectElement).value as AddableProviderType);
            setConnectError(null);
            setWdError(null);
            setWdTestSuccess(null);
          }}
        >
          <option value="dropbox">{t('library.providerDropbox')}</option>
          <option value="webdav">{t('library.providerWebdav')}</option>
          <option value="onedrive">{t('library.providerOnedrive')}</option>
        </select>
      </label>
      <div
        class="muted"
        data-testid="provider-type-description"
        style={{ fontSize: '0.8rem', marginTop: '6px' }}
      >
        {selectedProviderType === 'dropbox'
          ? t('library.providerDescDropbox')
          : selectedProviderType === 'webdav'
            ? t('library.providerDescWebdav')
            : t('library.providerDescOnedrive')}
      </div>
    </div>
  );
}
