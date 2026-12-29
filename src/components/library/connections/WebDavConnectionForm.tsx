import { useI18n } from '@/i18n';
import type { ConnectionState, ConnectionStore, ModalViewMode } from './connectionDialogTypes';
import { ConnectionCatalogControls } from './ConnectionCatalogControls';
import type { useWebDavConnection } from './useWebDavConnection';

type EditorProps = {
  editor: ReturnType<typeof useWebDavConnection>;
  connState: ConnectionState;
  connStore: ConnectionStore;
  emitToast: (message: string) => void;
  setViewMode: (view: ModalViewMode) => void;
  authStatusMap: Record<string, boolean>;
  showAppKeys: boolean;
  connectError: string | null;
  setConnectError: (message: string | null) => void;
};
export function WebDavConnectionForm(props: EditorProps) {
  const { editor, connState, connStore, emitToast } = props;
  const { editingWebDavId, wdError, wdTestSuccess } = editor;
  const webDavEditConnRaw = connState.connections.find((c) => c.sourceId === editingWebDavId);
  const webDavEditConn =
    webDavEditConnRaw?.providerType === 'webdav' ? webDavEditConnRaw : undefined;
  return (
    <div class="cloud-conn-card" data-testid="add-webdav-form">
      <WebDavConnectionFields editor={editor} />
      {webDavEditConn && (
        <ConnectionCatalogControls
          conn={webDavEditConn}
          connStore={connStore}
          emitToast={emitToast}
        />
      )}

      <WebDavConnectionStatus wdError={wdError} wdTestSuccess={wdTestSuccess} />
      <WebDavConnectionButtons {...props} />
    </div>
  );
}

function WebDavConnectionFields({ editor }: Pick<EditorProps, 'editor'>) {
  const { t } = useI18n();
  const {
    wdName,
    setWdName,
    wdUrl,
    setWdUrl,
    wdRootPath,
    setWdRootPath,
    wdUsername,
    setWdUsername,
    wdPassword,
    setWdPassword,
    wdReadOnly,
    setWdReadOnly,
  } = editor;
  return (
    <>
      <label class="settings-field">
        <span>{t('library.webdavName')}</span>
        <input
          type="text"
          class="text-input"
          data-testid="webdav-name-input"
          value={wdName}
          placeholder="Home NAS"
          onInput={(e) => setWdName((e.currentTarget as HTMLInputElement).value)}
        />
      </label>
      <label class="settings-field" style={{ marginTop: '6px' }}>
        <span>{t('library.webdavUrl')}</span>
        <input
          type="url"
          class="text-input"
          data-testid="webdav-url-input"
          value={wdUrl}
          placeholder="https://nas.example.com/dav"
          onInput={(e) => setWdUrl((e.currentTarget as HTMLInputElement).value)}
        />
      </label>
      <label class="settings-field" style={{ marginTop: '6px' }}>
        <span>{t('library.webdavRootPath')}</span>
        <input
          type="text"
          class="text-input"
          data-testid="webdav-root-input"
          value={wdRootPath}
          placeholder="Books"
          onInput={(e) => setWdRootPath((e.currentTarget as HTMLInputElement).value)}
        />
      </label>
      <label class="settings-field" style={{ marginTop: '6px' }}>
        <span>{t('library.webdavUsername')}</span>
        <input
          type="text"
          class="text-input"
          data-testid="webdav-user-input"
          value={wdUsername}
          autocomplete="username"
          onInput={(e) => setWdUsername((e.currentTarget as HTMLInputElement).value)}
        />
      </label>
      <label class="settings-field" style={{ marginTop: '6px' }}>
        <span>{t('library.webdavPassword')}</span>
        <input
          type="password"
          class="text-input"
          data-testid="webdav-pass-input"
          value={wdPassword}
          autocomplete="current-password"
          onInput={(e) => setWdPassword((e.currentTarget as HTMLInputElement).value)}
        />
      </label>
      <label class="checkbox-row" style={{ marginTop: '8px' }}>
        <input
          type="checkbox"
          data-testid="webdav-readonly-checkbox"
          checked={wdReadOnly}
          onChange={(e) => setWdReadOnly((e.currentTarget as HTMLInputElement).checked)}
        />
        <span>{t('library.webdavReadOnlyLabel')}</span>
      </label>
    </>
  );
}

function WebDavConnectionStatus({
  wdError,
  wdTestSuccess,
}: {
  wdError: string | null;
  wdTestSuccess: string | null;
}) {
  return (
    <>
      {wdError && (
        <div
          class="error-banner"
          data-testid="webdav-test-error"
          style={{ fontSize: '0.8rem', padding: '6px 8px', marginTop: '8px' }}
        >
          {wdError}
        </div>
      )}
      {wdTestSuccess && (
        <div
          class="card"
          role="status"
          data-testid="webdav-test-success"
          style={{
            fontSize: '0.8rem',
            padding: '6px 8px',
            marginTop: '8px',
            borderColor: 'var(--color-accent)',
            color: 'var(--color-accent)',
          }}
        >
          {wdTestSuccess}
        </div>
      )}
    </>
  );
}

function WebDavConnectionButtons({ editor, setViewMode }: EditorProps) {
  const { t } = useI18n();
  const { wdTesting, handleTestWebDav, handleSaveWebDav, setEditingWebDavId } = editor;
  return (
    <div
      style={{
        display: 'flex',
        flexWrap: 'wrap',
        justifyContent: 'space-between',
        gap: '8px',
        marginTop: '10px',
      }}
    >
      <button
        type="button"
        class="nav-btn"
        data-testid="webdav-test-btn"
        disabled={wdTesting}
        onClick={() => void handleTestWebDav()}
      >
        {wdTesting ? t('library.webdavTesting') : t('library.webdavTestBtn')}
      </button>
      <div style={{ display: 'flex', gap: '8px' }}>
        <button
          type="button"
          class="nav-btn"
          onClick={() => {
            setViewMode('list');
            setEditingWebDavId(null);
          }}
        >
          {t('common.cancel')}
        </button>
        <button
          type="button"
          class="primary-btn"
          data-testid="webdav-save-btn"
          onClick={handleSaveWebDav}
        >
          {t('library.save')}
        </button>
      </div>
    </div>
  );
}
