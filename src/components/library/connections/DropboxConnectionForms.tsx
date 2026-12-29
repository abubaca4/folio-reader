import { useI18n } from '@/i18n';
import { type DropboxConnectionConfig } from '@/storage';
import type { ConnectionState, ConnectionStore, ModalViewMode } from './connectionDialogTypes';
import { ConnectionCatalogControls } from './ConnectionCatalogControls';
import type { useDropboxConnection } from './useDropboxConnection';

type EditorProps = {
  editor: ReturnType<typeof useDropboxConnection>;
  connState: ConnectionState;
  connStore: ConnectionStore;
  emitToast: (message: string) => void;
  setViewMode: (view: ModalViewMode) => void;
  authStatusMap: Record<string, boolean>;
  showAppKeys: boolean;
  connectError: string | null;
  setConnectError: (message: string | null) => void;
};
export function DropboxEditForm(props: EditorProps) {
  const { editor, connState, connStore, emitToast, showAppKeys, connectError } = props;
  const {
    editingDropboxId,
    dbEditName,
    setDbEditName,
    dbEditAppKey,
    setDbEditAppKey,
    dbEditSubfolder,
    setDbEditSubfolder,
  } = editor;
  const { t } = useI18n();
  const dropboxEditConnRaw = connState.connections.find((c) => c.sourceId === editingDropboxId);
  const dropboxEditConn =
    dropboxEditConnRaw?.providerType === 'dropbox' ? dropboxEditConnRaw : undefined;
  return (
    <div class="cloud-conn-card" data-testid="edit-dropbox-form">
      <label class="settings-field">
        <span>{t('library.webdavName')}</span>
        <input
          type="text"
          class="text-input"
          data-testid="edit-dropbox-name-input"
          value={dbEditName}
          onInput={(e) => setDbEditName((e.currentTarget as HTMLInputElement).value)}
        />
      </label>
      {showAppKeys && (
        <label class="settings-field" style={{ marginTop: '6px' }}>
          <span>{t('library.dropboxAppKey')}</span>
          <input
            type="text"
            class="text-input"
            data-testid="edit-dropbox-app-key-input"
            value={dbEditAppKey}
            onInput={(e) => setDbEditAppKey((e.currentTarget as HTMLInputElement).value)}
          />
        </label>
      )}
      <label class="settings-field" style={{ marginTop: '6px' }}>
        <span>{t('library.dropboxSubfolder')}</span>
        <input
          type="text"
          class="text-input"
          data-testid="edit-dropbox-subfolder-input"
          value={dbEditSubfolder}
          placeholder="Books"
          onInput={(e) => setDbEditSubfolder((e.currentTarget as HTMLInputElement).value)}
        />
      </label>
      {dropboxEditConn && (
        <ConnectionCatalogControls
          conn={dropboxEditConn}
          connStore={connStore}
          emitToast={emitToast}
        />
      )}
      {connectError && (
        <div
          class="error-banner"
          style={{ fontSize: '0.8rem', padding: '6px 8px', marginTop: '8px' }}
        >
          {connectError}
        </div>
      )}

      <DropboxEditActions {...props} dropboxEditConn={dropboxEditConn} />
    </div>
  );
}

function DropboxEditActions({
  editor,
  setViewMode,
  authStatusMap,
  dropboxEditConn,
}: EditorProps & { dropboxEditConn?: DropboxConnectionConfig }) {
  const { t } = useI18n();
  const { startDropboxOAuth, setEditingDropboxId, handleSaveDropboxEdit } = editor;
  return (
    <div
      style={{
        display: 'flex',
        justifyContent: 'flex-end',
        gap: '8px',
        marginTop: '10px',
      }}
    >
      {dropboxEditConn && (
        <button
          type="button"
          class="nav-btn"
          data-testid={`reconnect-dropbox-${dropboxEditConn.sourceId}`}
          onClick={() =>
            void startDropboxOAuth({
              sourceId: dropboxEditConn.sourceId,
              appKey: dropboxEditConn.appKey,
              booksSubfolder: dropboxEditConn.booksSubfolder,
            })
          }
        >
          {authStatusMap[dropboxEditConn.sourceId] ? t('library.reconnect') : t('library.connect')}
        </button>
      )}
      <button
        type="button"
        class="nav-btn"
        onClick={() => {
          setViewMode('list');
          setEditingDropboxId(null);
        }}
      >
        {t('common.cancel')}
      </button>
      <button
        type="button"
        class="primary-btn"
        data-testid="dropbox-save-edit-submit"
        onClick={handleSaveDropboxEdit}
      >
        {t('library.saveConnectionChanges')}
      </button>
    </div>
  );
}

export function DropboxAddForm(props: EditorProps) {
  const { editor, showAppKeys, connectError } = props;
  const {
    draftDropboxName,
    setDraftDropboxName,
    draftAppKey,
    setDraftAppKey,
    draftSubfolder,
    setDraftSubfolder,
  } = editor;
  const { t } = useI18n();
  return (
    <div class="cloud-conn-card" data-testid="add-dropbox-form">
      <label class="settings-field">
        <span>{t('library.webdavName')}</span>
        <input
          type="text"
          class="text-input"
          data-testid="dropbox-name-input"
          value={draftDropboxName}
          placeholder="Dropbox"
          onInput={(e) => setDraftDropboxName((e.currentTarget as HTMLInputElement).value)}
        />
      </label>
      {showAppKeys && (
        <label class="settings-field">
          <span>{t('library.dropboxAppKey')}</span>
          <input
            type="text"
            class="text-input"
            data-testid="dropbox-app-key-input"
            value={draftAppKey}
            placeholder="xxxxxxxxxxxxxxx"
            onInput={(e) => setDraftAppKey((e.currentTarget as HTMLInputElement).value)}
          />
          <span class="muted" style={{ fontSize: '0.76rem' }}>
            {t('library.dropboxAppKeyHint')}
          </span>
        </label>
      )}
      <label class="settings-field" style={{ marginTop: '6px' }}>
        <span>{t('library.dropboxSubfolder')}</span>
        <input
          type="text"
          class="text-input"
          data-testid="dropbox-subfolder-input"
          value={draftSubfolder}
          placeholder="Books"
          onInput={(e) => setDraftSubfolder((e.currentTarget as HTMLInputElement).value)}
        />
      </label>
      {connectError && (
        <div
          class="error-banner"
          style={{ fontSize: '0.8rem', padding: '6px 8px', marginTop: '8px' }}
        >
          {connectError}
        </div>
      )}

      <DropboxAddActions {...props} />
    </div>
  );
}

function DropboxAddActions({ editor, connState, setViewMode }: EditorProps) {
  const { t } = useI18n();
  const { startDropboxOAuth, draftAppKey, draftSubfolder, draftDropboxName } = editor;
  return (
    <div
      style={{
        display: 'flex',
        justifyContent: 'flex-end',
        gap: '8px',
        marginTop: '10px',
      }}
    >
      <button type="button" class="nav-btn" onClick={() => setViewMode('list')}>
        {t('common.cancel')}
      </button>
      <button
        type="button"
        class="primary-btn"
        data-testid="dropbox-connect-submit"
        onClick={() => {
          const existingCount = connState.connections.length;
          const newSourceId =
            existingCount === 0 ? 'dropbox:default' : `dropbox:acct_${Date.now().toString(36)}`;
          void startDropboxOAuth({
            sourceId: newSourceId,
            appKey: draftAppKey,
            booksSubfolder: draftSubfolder,
            ...(draftDropboxName.trim() ? { displayName: draftDropboxName.trim() } : {}),
          });
        }}
      >
        {t('library.connect')}
      </button>
    </div>
  );
}
