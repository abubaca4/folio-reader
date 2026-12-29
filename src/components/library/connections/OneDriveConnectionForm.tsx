import type { OneDriveConnectionConfig } from '@/storage/onedrive/config';
import { useI18n } from '@/i18n';
import type { ConnectionState, ConnectionStore, ModalViewMode } from './connectionDialogTypes';
import { ConnectionCatalogControls } from './ConnectionCatalogControls';
import type { useOneDriveConnection } from './useOneDriveConnection';

type EditorProps = {
  editor: ReturnType<typeof useOneDriveConnection>;
  connState: ConnectionState;
  connStore: ConnectionStore;
  emitToast: (message: string) => void;
  setViewMode: (view: ModalViewMode) => void;
  authStatusMap: Record<string, boolean>;
  showAppKeys: boolean;
  connectError: string | null;
  setConnectError: (message: string | null) => void;
};
export function OneDriveConnectionForm(props: EditorProps & { oneDriveEditId: string | null }) {
  const { editor, connState, oneDriveEditId, connectError, setViewMode } = props;
  const {
    oneDriveAuthBusy,
    handleSaveOneDriveEdit,
    startOneDriveOAuth,
    draftOneDriveClientId,
    draftOneDriveBooksRoot,
    draftOneDriveSubfolder,
    draftOneDriveName,
    draftOneDriveCanWriteBooks,
  } = editor;
  const { t } = useI18n();
  const oneDriveEditConnRaw = connState.connections.find((c) => c.sourceId === oneDriveEditId);
  const oneDriveEditConn =
    oneDriveEditConnRaw?.providerType === 'onedrive' ? oneDriveEditConnRaw : undefined;
  return (
    <form
      class="cloud-conn-card"
      data-testid={oneDriveEditId ? 'edit-onedrive-form' : 'add-onedrive-form'}
      onSubmit={(e) => {
        e.preventDefault();
        if (oneDriveEditId) {
          void handleSaveOneDriveEdit(oneDriveEditId);
        } else {
          void startOneDriveOAuth({
            clientId: draftOneDriveClientId,
            booksRoot: draftOneDriveBooksRoot,
            booksSubfolder: draftOneDriveSubfolder,
            ...(draftOneDriveName.trim() ? { displayName: draftOneDriveName.trim() } : {}),
            ...(draftOneDriveBooksRoot === 'drive' && draftOneDriveCanWriteBooks
              ? { canWriteBooks: true }
              : {}),
          });
        }
      }}
    >
      <OneDriveFields {...props} />
      {oneDriveEditConn && <OneDriveEditActions {...props} oneDriveEditConn={oneDriveEditConn} />}
      {connectError && (
        <div class="error-banner" role="alert">
          {connectError}
        </div>
      )}
      <div
        style={{
          display: 'flex',
          justifyContent: 'flex-end',
          gap: '8px',
          marginTop: '10px',
        }}
      >
        <button
          type="button"
          class="nav-btn"
          disabled={oneDriveAuthBusy}
          onClick={() => setViewMode('list')}
        >
          {t('common.cancel')}
        </button>
        <button
          type="submit"
          class="primary-btn"
          data-testid={oneDriveEditId ? 'onedrive-save-edit-submit' : 'onedrive-connect-submit'}
          disabled={oneDriveAuthBusy}
        >
          {t(oneDriveEditId ? 'library.saveConnectionChanges' : 'library.connect')}
        </button>
      </div>
    </form>
  );
}

function OneDriveFields({ editor, showAppKeys, setConnectError }: EditorProps) {
  const { t } = useI18n();
  const {
    draftOneDriveName,
    setDraftOneDriveName,
    draftOneDriveClientId,
    setDraftOneDriveClientId,
    oneDriveAuthBusy,
    draftOneDriveBooksRoot,
    setDraftOneDriveBooksRoot,
  } = editor;
  return (
    <>
      <label class="settings-field">
        <span>{t('library.webdavName')}</span>
        <input
          type="text"
          class="text-input"
          data-testid="onedrive-name-input"
          value={draftOneDriveName}
          placeholder="OneDrive"
          disabled={oneDriveAuthBusy}
          onInput={(e) => setDraftOneDriveName(e.currentTarget.value)}
        />
      </label>
      {showAppKeys && (
        <label class="settings-field" style={{ marginTop: '6px' }}>
          <span>{t('library.onedriveClientId')}</span>
          <input
            type="text"
            class="text-input"
            data-testid="onedrive-client-id-input"
            value={draftOneDriveClientId}
            disabled={oneDriveAuthBusy}
            onInput={(e) => setDraftOneDriveClientId(e.currentTarget.value)}
          />
        </label>
      )}

      <label class="settings-field" style={{ marginTop: '6px' }}>
        <span>{t('library.onedriveBooksRoot')}</span>
        <select
          class="select-control"
          data-testid="onedrive-books-root-select"
          aria-describedby="onedrive-books-root-hint"
          value={draftOneDriveBooksRoot}
          disabled={oneDriveAuthBusy}
          onChange={(e) => {
            setDraftOneDriveBooksRoot(e.currentTarget.value === 'drive' ? 'drive' : 'app');
            setConnectError(null);
          }}
        >
          <option value="app">{t('library.onedriveBooksRootApp')}</option>
          <option value="drive">{t('library.onedriveBooksRootDrive')}</option>
        </select>
      </label>
      <div id="onedrive-books-root-hint" class="muted" style={{ fontSize: '0.75rem' }}>
        {t(
          draftOneDriveBooksRoot === 'app'
            ? 'library.onedriveBooksRootAppHint'
            : 'library.onedriveBooksRootDriveHint'
        )}
      </div>

      {draftOneDriveBooksRoot === 'drive' && <OneDriveWritePermissions editor={editor} />}
    </>
  );
}

function OneDriveWritePermissions({ editor }: Pick<EditorProps, 'editor'>) {
  const { t } = useI18n();
  const {
    oneDriveAuthBusy,
    draftOneDriveSubfolder,
    setDraftOneDriveSubfolder,
    draftOneDriveCanWriteBooks,
    setDraftOneDriveCanWriteBooks,
    draftOneDriveBooksRoot,
  } = editor;
  return (
    <>
      {draftOneDriveBooksRoot === 'drive' && (
        <label class="settings-field" style={{ marginTop: '6px' }}>
          <span>{t('library.dropboxSubfolder')}</span>
          <input
            type="text"
            class="text-input"
            data-testid="onedrive-subfolder-input"
            aria-describedby="onedrive-books-root-hint"
            value={draftOneDriveSubfolder}
            disabled={oneDriveAuthBusy}
            onInput={(e) => setDraftOneDriveSubfolder(e.currentTarget.value)}
          />
        </label>
      )}
      {draftOneDriveBooksRoot === 'drive' && (
        <>
          <label class="checkbox-row" style={{ marginTop: '8px' }}>
            <input
              type="checkbox"
              data-testid="onedrive-write-access-checkbox"
              aria-describedby="onedrive-form-write-permission"
              checked={draftOneDriveCanWriteBooks}
              disabled={oneDriveAuthBusy}
              onChange={(e) => setDraftOneDriveCanWriteBooks(e.currentTarget.checked)}
            />
            <span>{t('library.onedriveAllowWriteAccess')}</span>
          </label>
          <div id="onedrive-form-write-permission" class="muted" style={{ fontSize: '0.75rem' }}>
            {t('library.onedriveWritePermissionHint')}
          </div>
        </>
      )}
    </>
  );
}

function OneDriveEditActions({
  editor,
  connStore,
  emitToast,
  authStatusMap,
  oneDriveEditConn,
}: EditorProps & { oneDriveEditConn: OneDriveConnectionConfig }) {
  const { t } = useI18n();
  const { oneDriveAuthBusy, startOneDriveOAuth } = editor;
  const oneDriveEditReadOnly = Boolean(
    oneDriveEditConn &&
    (oneDriveEditConn.booksRoot ?? 'drive') === 'drive' &&
    !oneDriveEditConn.canWriteBooks
  );

  return (
    <>
      <div style={{ display: 'flex', gap: '8px', marginTop: '10px', flexWrap: 'wrap' }}>
        <button
          type="button"
          class="nav-btn"
          data-testid={`reconnect-onedrive-${oneDriveEditConn.sourceId}`}
          style={{ fontSize: '0.8rem', padding: '4px 10px' }}
          disabled={oneDriveAuthBusy}
          onClick={() =>
            void startOneDriveOAuth({
              sourceId: oneDriveEditConn.sourceId,
              clientId: oneDriveEditConn.clientId,
              booksSubfolder: oneDriveEditConn.booksSubfolder,
              booksRoot: oneDriveEditConn.booksRoot ?? 'drive',
              displayName: oneDriveEditConn.displayName,
              ...((oneDriveEditConn.booksRoot ?? 'drive') === 'drive' &&
              oneDriveEditConn.canWriteBooks !== undefined
                ? { canWriteBooks: oneDriveEditConn.canWriteBooks }
                : {}),
            })
          }
        >
          {authStatusMap[oneDriveEditConn.sourceId] ? t('library.reconnect') : t('library.connect')}
        </button>
        {oneDriveEditReadOnly && (
          <button
            type="button"
            class="nav-btn"
            data-testid={`upgrade-onedrive-${oneDriveEditConn.sourceId}`}
            aria-describedby={`onedrive-write-permission-${oneDriveEditConn.sourceId}`}
            style={{ fontSize: '0.8rem', padding: '4px 10px' }}
            disabled={oneDriveAuthBusy}
            onClick={() =>
              void startOneDriveOAuth({
                sourceId: oneDriveEditConn.sourceId,
                clientId: oneDriveEditConn.clientId,
                booksSubfolder: oneDriveEditConn.booksSubfolder,
                booksRoot: 'drive',
                canWriteBooks: true,
              })
            }
          >
            {t('library.onedriveReconnectWithWriteAccess')}
          </button>
        )}
      </div>
      {oneDriveEditReadOnly && (
        <div
          id={`onedrive-write-permission-${oneDriveEditConn.sourceId}`}
          class="muted"
          style={{ fontSize: '0.75rem' }}
        >
          {t('library.onedriveWritePermissionHint')}
        </div>
      )}
      {
        <ConnectionCatalogControls
          conn={oneDriveEditConn}
          connStore={connStore}
          emitToast={emitToast}
        />
      }
    </>
  );
}
