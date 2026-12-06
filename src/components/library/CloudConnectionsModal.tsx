import { useEffect, useState } from 'preact/hooks';
import { BackHistoryIcon, DropboxIcon, WebDavServerIcon } from '@/components/icons';
import { useI18n } from '@/i18n';
import { useOverlayBackHandler } from '@/router/overlayHistory';
import {
  CloudStorageError,
  DEFAULT_DROPBOX_APP_KEY,
  formatCloudError,
  isBlockedMixedContentWebDavUrl,
  useCloudConnections,
  type WebDavAuthConfig,
  type WebDavConnectionConfig,
} from '@/storage';
import { getCloudSyncEngine } from '@/sync';

export interface CloudConnectionsModalProps {
  open: boolean;
  onClose: () => void;
}

type ModalViewMode = 'list' | 'add' | 'edit-webdav';
type AddableProviderType = 'dropbox' | 'webdav';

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
  const [viewMode, setViewMode] = useState<ModalViewMode>('list');
  const [selectedProviderType, setSelectedProviderType] =
    useState<AddableProviderType>('dropbox');

  const [draftAppKey, setDraftAppKey] = useState(DEFAULT_DROPBOX_APP_KEY);
  const [draftSubfolder, setDraftSubfolder] = useState('');
  const [connectError, setConnectError] = useState<string | null>(null);

  const [editingWebDavId, setEditingWebDavId] = useState<string | null>(null);
  const [wdName, setWdName] = useState('');
  const [wdUrl, setWdUrl] = useState('');
  const [wdRootPath, setWdRootPath] = useState('');
  const [wdUsername, setWdUsername] = useState('');
  const [wdPassword, setWdPassword] = useState('');
  const [wdTesting, setWdTesting] = useState(false);
  const [wdTestSuccess, setWdTestSuccess] = useState<string | null>(null);
  const [wdError, setWdError] = useState<string | null>(null);

  useOverlayBackHandler(open, () => {
    if (viewMode !== 'list') {
      setViewMode('list');
      setEditingWebDavId(null);
    } else {
      onClose();
    }
  });

  useEffect(() => {
    if (!open) {
      setViewMode('list');
      setEditingWebDavId(null);
      setConnectError(null);
      setWdError(null);
      setWdTestSuccess(null);
      return;
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        if (viewMode !== 'list') {
          setViewMode('list');
          setEditingWebDavId(null);
        } else {
          onClose();
        }
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [open, onClose, viewMode]);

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

  const resetWebDavDraft = () => {
    setEditingWebDavId(null);
    setWdName('');
    setWdUrl('');
    setWdRootPath('');
    setWdUsername('');
    setWdPassword('');
    setWdError(null);
    setWdTestSuccess(null);
  };

  const openAddConnectionView = () => {
    setConnectError(null);
    resetWebDavDraft();
    setSelectedProviderType('dropbox');
    setViewMode('add');
  };

  const openEditWebDavForm = (conn: WebDavConnectionConfig) => {
    setEditingWebDavId(conn.sourceId);
    setWdName(conn.displayName);
    setWdUrl(conn.baseUrl);
    setWdRootPath(conn.booksRootPath);
    setWdUsername(conn.auth.type === 'basic' ? conn.auth.username : '');
    setWdPassword(conn.auth.type === 'basic' ? conn.auth.password : '');
    setWdError(null);
    setWdTestSuccess(null);
    setViewMode('edit-webdav');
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
      if (isBlockedMixedContentWebDavUrl(cleanedUrl)) {
        setWdError(t('library.webdavMixedContent'));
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
    setViewMode('list');
    setEditingWebDavId(null);
  };

  const showWebDavSection =
    viewMode === 'edit-webdav' || (viewMode === 'add' && selectedProviderType === 'webdav');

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
          {viewMode === 'list' ? (
            <>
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

                <button
                  type="button"
                  class="primary-btn cloud-conn-add-btn"
                  data-testid="add-connection-btn"
                  onClick={openAddConnectionView}
                >
                  + {t('library.addConnection')}
                </button>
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
            </>
          ) : (
            <div data-testid="add-connection-panel">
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
                  onClick={() => {
                    setViewMode('list');
                    setEditingWebDavId(null);
                  }}
                >
                  <BackHistoryIcon className="ui-icon" /> <span>{t('library.back')}</span>
                </button>
                <strong>
                  {viewMode === 'edit-webdav'
                    ? t('library.editWebdav')
                    : t('library.addConnection')}
                </strong>
              </div>

              {viewMode === 'add' && (
                <div class="cloud-conn-card" style={{ marginBottom: '10px' }}>
                  <label class="settings-field">
                    <span>{t('library.providerTypeLabel')}</span>
                    <select
                      class="select-control"
                      data-testid="add-provider-type-select"
                      value={selectedProviderType}
                      onChange={(e) => {
                        setSelectedProviderType(
                          (e.target as HTMLSelectElement).value as AddableProviderType
                        );
                        setConnectError(null);
                        setWdError(null);
                        setWdTestSuccess(null);
                      }}
                    >
                      <option value="dropbox">{t('library.providerDropbox')}</option>
                      <option value="webdav">{t('library.providerWebdav')}</option>
                    </select>
                  </label>
                  <div
                    class="muted"
                    data-testid="provider-type-description"
                    style={{ fontSize: '0.8rem', marginTop: '6px' }}
                  >
                    {selectedProviderType === 'dropbox'
                      ? t('library.providerDescDropbox')
                      : t('library.providerDescWebdav')}
                  </div>
                </div>
              )}

              {viewMode === 'add' && selectedProviderType === 'dropbox' && (
                <div class="cloud-conn-card" data-testid="add-dropbox-form">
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
                      onInput={(e) =>
                        setDraftSubfolder((e.currentTarget as HTMLInputElement).value)
                      }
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
                      onClick={() => setViewMode('list')}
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

              {showWebDavSection && (
                <div class="cloud-conn-card" data-testid="add-webdav-form">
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
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
