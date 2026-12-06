import { useEffect, useState } from 'preact/hooks';
import { DropboxIcon, WebDavServerIcon } from '@/components/icons';
import { useI18n } from '@/i18n';
import { useOverlayBackHandler } from '@/router/overlayHistory';
import {
  CloudStorageError,
  DEFAULT_DROPBOX_APP_KEY,
  formatCloudError,
  useCloudConnections,
  type WebDavAuthConfig,
  type WebDavConnectionConfig,
} from '@/storage';
import { getCloudSyncEngine } from '@/sync';

export interface CloudConnectionsModalProps {
  open: boolean;
  onClose: () => void;
}

function getWebDavHostLabel(baseUrl: string): string {
  try {
    return new URL(baseUrl).host;
  } catch {
    return baseUrl;
  }
}

export function CloudConnectionsModal({ open, onClose }: CloudConnectionsModalProps) {
  const { t } = useI18n();
  const [connState, connStore] = useCloudConnections();
  const [authStatusMap, setAuthStatusMap] = useState<Record<string, boolean>>({});
  const [showAddDropbox, setShowAddDropbox] = useState(false);
  const [draftAppKey, setDraftAppKey] = useState(DEFAULT_DROPBOX_APP_KEY);
  const [draftSubfolder, setDraftSubfolder] = useState('');
  const [connectError, setConnectError] = useState<string | null>(null);

  const [showWebDavForm, setShowWebDavForm] = useState(false);
  const [editingWebDavId, setEditingWebDavId] = useState<string | null>(null);
  const [wdName, setWdName] = useState('');
  const [wdUrl, setWdUrl] = useState('');
  const [wdRootPath, setWdRootPath] = useState('');
  const [wdUsername, setWdUsername] = useState('');
  const [wdPassword, setWdPassword] = useState('');
  const [wdTesting, setWdTesting] = useState(false);
  const [wdTestSuccess, setWdTestSuccess] = useState<string | null>(null);
  const [wdError, setWdError] = useState<string | null>(null);

  useOverlayBackHandler(open, onClose);

  useEffect(() => {
    if (!open) {
      setConnectError(null);
      setWdError(null);
      setWdTestSuccess(null);
      return;
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [open, onClose]);

  useEffect(() => {
    if (!open) return;
    let active = true;
    const providers = connStore.getBookSourceProviders();
    void Promise.all(
      providers.map(async (p) => [p.sourceId, await p.isAuthenticated().catch(() => false)] as const)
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

  if (!open) return null;

  const startDropboxOAuth = async (params: {
    sourceId: string;
    appKey: string;
    booksSubfolder: string;
  }) => {
    setConnectError(null);
    try {
      const req = await connStore.createPendingDropboxAuth({
        sourceId: params.sourceId,
        appKey: params.appKey,
        booksSubfolder: params.booksSubfolder,
        displayName: params.booksSubfolder ? `Dropbox (${params.booksSubfolder})` : 'Dropbox',
      });
      if (typeof window !== 'undefined' && typeof window.location?.assign === 'function') {
        window.location.assign(req.url);
      }
    } catch (err) {
      console.error('[CloudConnectionsModal] OAuth redirect failed:', err);
      setConnectError(
        err instanceof CloudStorageError || err instanceof TypeError
          ? formatCloudError(err, t)
          : err instanceof Error
            ? err.message
            : String(err)
      );
    }
  };

  const openNewWebDavForm = () => {
    setShowAddDropbox(false);
    setEditingWebDavId(null);
    setWdName('');
    setWdUrl('');
    setWdRootPath('');
    setWdUsername('');
    setWdPassword('');
    setWdError(null);
    setWdTestSuccess(null);
    setShowWebDavForm((v) => (editingWebDavId ? true : !v));
  };

  const openEditWebDavForm = (conn: WebDavConnectionConfig) => {
    setShowAddDropbox(false);
    setEditingWebDavId(conn.sourceId);
    setWdName(conn.displayName);
    setWdUrl(conn.baseUrl);
    setWdRootPath(conn.booksRootPath);
    setWdUsername(conn.auth.type === 'basic' ? conn.auth.username : '');
    setWdPassword(conn.auth.type === 'basic' ? conn.auth.password : '');
    setWdError(null);
    setWdTestSuccess(null);
    setShowWebDavForm(true);
  };

  const buildValidatedWebDavPayload = (): {
    baseUrl: string;
    booksRootPath: string;
    auth: WebDavAuthConfig;
    displayName: string;
  } | null => {
    const cleanedUrl = wdUrl.trim().replace(/\/+$/, '');
    try {
      const parsed = new URL(cleanedUrl);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        setWdError(t('library.webdavInvalidUrl'));
        return null;
      }
      const auth: WebDavAuthConfig =
        wdUsername.trim() || wdPassword
          ? { type: 'basic', username: wdUsername.trim(), password: wdPassword }
          : { type: 'none' };
      return {
        baseUrl: cleanedUrl,
        booksRootPath: wdRootPath.trim(),
        auth,
        displayName: wdName.trim() || parsed.host,
      };
    } catch {
      setWdError(t('library.webdavInvalidUrl'));
      return null;
    }
  };

  const handleTestWebDav = async () => {
    setWdError(null);
    setWdTestSuccess(null);
    const payload = buildValidatedWebDavPayload();
    if (!payload) return;

    setWdTesting(true);
    try {
      await connStore.testWebDavConnection({
        baseUrl: payload.baseUrl,
        booksRootPath: payload.booksRootPath,
        auth: payload.auth,
      });
      setWdTestSuccess(t('library.webdavTestOk'));
    } catch (err) {
      const msg = formatCloudError(err, t);
      const isNet =
        err instanceof TypeError ||
        (err instanceof CloudStorageError && err.code === 'NETWORK_ERROR');
      setWdError(isNet ? `${msg} ${t('library.webdavCorsHint')}` : msg);
    } finally {
      setWdTesting(false);
    }
  };

  const handleSaveWebDav = () => {
    setWdError(null);
    setWdTestSuccess(null);
    const payload = buildValidatedWebDavPayload();
    if (!payload) return;
    connStore.upsertWebDavConnection({
      sourceId: editingWebDavId ?? undefined,
      displayName: payload.displayName,
      baseUrl: payload.baseUrl,
      booksRootPath: payload.booksRootPath,
      auth: payload.auth,
      enabled: true,
    });
    setShowWebDavForm(false);
    setEditingWebDavId(null);
  };

  return (
    <div
      class="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={t('library.cloudConnections')}
      data-testid="cloud-connections-modal"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div class="modal-dialog card cloud-connections-dialog">
        <div class="modal-header-row">
          <strong>{t('library.cloudConnections')}</strong>
          <button type="button" class="nav-btn" aria-label={t('common.close')} onClick={onClose}>
            ×
          </button>
        </div>

        <div class="modal-scroll-body" data-testid="drawer-cloud-connections">
          <div class="cloud-conn-toolbar">
            <label class="settings-field cloud-conn-toolbar-field">
              <span class="muted" style={{ fontSize: '0.82rem' }}>
                {t('library.syncBackendLabel')}
              </span>
              <select
                class="select-control"
                data-testid="drawer-sync-backend-select"
                value={connState.activeSyncSourceId ?? ''}
                onChange={(e) => {
                  const val = (e.target as HTMLSelectElement).value;
                  connStore.setActiveSyncSourceId(val || null);
                  if (val) {
                    void getCloudSyncEngine()?.syncNow({ forcePull: true, fullPush: true });
                  }
                }}
              >
                <option value="">{t('library.syncBackendNone')}</option>
                {connState.connections.map((conn) => (
                  <option key={conn.sourceId} value={conn.sourceId}>
                    {conn.displayName} (
                    {conn.providerType === 'dropbox'
                      ? (conn.accountLabel ?? conn.sourceId)
                      : getWebDavHostLabel(conn.baseUrl)}
                    )
                  </option>
                ))}
              </select>
            </label>

            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px' }}>
              <button
                type="button"
                class="primary-btn cloud-conn-add-btn"
                data-testid="toggle-add-dropbox-btn"
                onClick={() => {
                  setShowWebDavForm(false);
                  setShowAddDropbox((v) => !v);
                }}
              >
                + {t('library.addDropbox')}
              </button>
              <button
                type="button"
                class="nav-btn cloud-conn-add-btn"
                data-testid="toggle-add-webdav-btn"
                onClick={openNewWebDavForm}
              >
                + {t('library.addWebdav')}
              </button>
            </div>
          </div>

          {connState.connections.length === 0 ? (
            <p class="muted" style={{ fontSize: '0.86rem', margin: '0 0 10px' }}>
              {t('library.noCloudSources')}
            </p>
          ) : (
            <ul class="cloud-connections-list">
              {connState.connections.map((conn) => {
                const isAuthed = authStatusMap[conn.sourceId] ?? false;
                const isActiveSync = connState.activeSyncSourceId === conn.sourceId;
                const isWebDav = conn.providerType === 'webdav';
                return (
                  <li
                    key={conn.sourceId}
                    class="cloud-conn-card"
                    data-testid={`conn-card-${conn.sourceId}`}
                  >
                    <div class="cloud-conn-header">
                      <span class="cloud-conn-name">
                        {isWebDav ? (
                          <WebDavServerIcon className="ui-icon" />
                        ) : (
                          <DropboxIcon className="ui-icon" />
                        )}
                        <span>{conn.displayName}</span>
                      </span>
                      <span class="provider-capability-badge">
                        {t('library.capabilityBooksSync')}
                      </span>
                    </div>
                    <div class="muted" style={{ fontSize: '0.8rem' }}>
                      {isWebDav ? (
                        <>
                          {getWebDavHostLabel(conn.baseUrl)}
                          {conn.auth.type === 'basic' && conn.auth.username
                            ? ` • ${conn.auth.username}`
                            : ''}
                          {conn.booksRootPath ? ` • /${conn.booksRootPath}` : ''}
                        </>
                      ) : (
                        <>
                          {isAuthed ? t('library.connected') : t('library.connect')}
                          {conn.accountLabel ? ` • ${conn.accountLabel}` : ''}
                          {conn.booksSubfolder ? ` • /${conn.booksSubfolder}` : ''}
                        </>
                      )}
                    </div>
                    <div class="cloud-conn-actions">
                      {isWebDav ? (
                        <button
                          type="button"
                          class="nav-btn"
                          data-testid={`edit-webdav-${conn.sourceId}`}
                          style={{ fontSize: '0.8rem', padding: '4px 10px' }}
                          onClick={() => openEditWebDavForm(conn)}
                        >
                          {t('library.edit')}
                        </button>
                      ) : (
                        <button
                          type="button"
                          class="nav-btn"
                          style={{ fontSize: '0.8rem', padding: '4px 10px' }}
                          onClick={() =>
                            void startDropboxOAuth({
                              sourceId: conn.sourceId,
                              appKey: conn.appKey,
                              booksSubfolder: conn.booksSubfolder,
                            })
                          }
                        >
                          {isAuthed ? t('library.reconnect') : t('library.connect')}
                        </button>
                      )}
                      <button
                        type="button"
                        class={`nav-btn ${isActiveSync ? 'nav-btn-active' : ''}`}
                        style={{ fontSize: '0.8rem', padding: '4px 10px' }}
                        onClick={() =>
                          connStore.setActiveSyncSourceId(isActiveSync ? null : conn.sourceId)
                        }
                      >
                        {isActiveSync ? t('library.syncingHere') : t('library.useForSync')}
                      </button>
                      <button
                        type="button"
                        class="nav-btn"
                        style={{ fontSize: '0.8rem', padding: '4px 10px' }}
                        onClick={() => void connStore.removeConnection(conn.sourceId)}
                      >
                        {t('library.disconnect')}
                      </button>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}

          {showAddDropbox && (
            <div class="cloud-conn-card" style={{ marginTop: '10px' }} data-testid="add-dropbox-form">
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
                <div class="error-banner" style={{ fontSize: '0.8rem', padding: '6px 8px' }}>
                  {connectError}
                </div>
              )}
              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '8px', marginTop: '8px' }}>
                <button
                  type="button"
                  class="nav-btn"
                  onClick={() => setShowAddDropbox(false)}
                >
                  {t('common.cancel')}
                </button>
                <button
                  type="button"
                  class="primary-btn"
                  data-testid="dropbox-connect-submit"
                  onClick={() => {
                    const existingCount = connState.connections.length;
                    const newSourceId =
                      existingCount === 0
                        ? 'dropbox:default'
                        : `dropbox:acct_${Date.now().toString(36)}`;
                    void startDropboxOAuth({
                      sourceId: newSourceId,
                      appKey: draftAppKey,
                      booksSubfolder: draftSubfolder,
                    });
                  }}
                >
                  {t('library.connect')}
                </button>
              </div>
            </div>
          )}

          {showWebDavForm && (
            <div class="cloud-conn-card" style={{ marginTop: '10px' }} data-testid="add-webdav-form">
              <strong style={{ display: 'block', marginBottom: '6px' }}>
                {editingWebDavId ? t('library.editWebdav') : t('library.addWebdav')}
              </strong>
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
                  placeholder="books"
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
              <div
                style={{
                  display: 'flex',
                  flexWrap: 'wrap',
                  justifyContent: 'space-between',
                  gap: '8px',
                  marginTop: '8px',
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
                      setShowWebDavForm(false);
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
            </div>
          )}

          <div class="provider-capabilities-list" data-testid="provider-capabilities-list">
            <div class="provider-cap-row">
              <span>{t('library.providerDropbox')}</span>
              <span class="provider-capability-badge">{t('library.capabilityBooksSync')}</span>
            </div>
            <div class="provider-cap-row">
              <span>{t('library.providerWebdav')}</span>
              <span class="provider-capability-badge">{t('library.capabilityBooksSync')}</span>
            </div>
            <div class="provider-cap-row muted">
              <span>{t('library.providerGdrive')}</span>
              <span class="provider-capability-badge provider-capability-sync-only">
                {t('library.capabilitySyncOnly')}
              </span>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
