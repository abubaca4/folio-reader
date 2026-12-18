import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { BackHistoryIcon, CloudIcon, DropboxIcon, WebDavServerIcon } from '@/components/icons';
import { useI18n } from '@/i18n';
import { useOverlayBackHandler } from '@/router/overlayHistory';
import {
  CloudStorageError,
  computeRuntimeRedirectUri,
  DEFAULT_DROPBOX_APP_KEY,
  DEFAULT_ONEDRIVE_CLIENT_ID,
  type DropboxConnectionConfig,
  formatCloudError,
  getOneDriveAuthErrorCodes,
  getPersistedProgressIndex,
  isBlockedMixedContentWebDavUrl,
  isOneDriveClientId,
  listBooks,
  useCloudConnections,
  type WebDavAuthConfig,
  type WebDavConnectionConfig,
  useReaderSettings,
} from '@/storage';
import {
  getCloudSyncEngine,
  type SyncBackendProbeResult,
  type SyncBackendSwitchStrategy,
} from '@/sync';
import type { OneDriveConnectionConfig } from '@/storage/onedrive/config';
import { MetadataCatalogScanControl } from './MetadataCatalogScanControl';

export interface CloudConnectionsModalProps {
  open: boolean;
  onClose: () => void;
  onNotify?: (message: string) => void;
}

type ModalViewMode = 'list' | 'add' | 'edit-webdav' | 'edit-dropbox' | 'edit-onedrive';
type OneDriveBooksRoot = 'app' | 'drive';
type AddableProviderType = 'dropbox' | 'webdav' | 'onedrive';

interface PendingSwitchDialogState {
  targetId: string;
  probe: SyncBackendProbeResult;
  mode: 'empty-remote' | 'populated-remote';
}

function getWebDavHostLabel(baseUrl: string): string {
  try {
    return new URL(baseUrl).host;
  } catch {
    return baseUrl;
  }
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

export function CloudConnectionsModal({ open, onClose, onNotify }: CloudConnectionsModalProps) {
  const { t } = useI18n();
  const [connState, connStore] = useCloudConnections();
  const [readerSettings] = useReaderSettings();
  const showAppKeys = readerSettings.showCloudAppKeys;
  const [authStatusMap, setAuthStatusMap] = useState<Record<string, boolean>>({});
  const [viewMode, setViewMode] = useState<ModalViewMode>('list');
  const [selectedProviderType, setSelectedProviderType] = useState<AddableProviderType>('dropbox');

  const [disconnectTarget, setDisconnectTarget] = useState<{
    sourceId: string;
    name: string;
  } | null>(null);
  const disconnecting = useRef(false);
  const syncSelectRef = useRef<HTMLSelectElement>(null);
  const [pendingSwitch, setPendingSwitch] = useState<PendingSwitchDialogState | null>(null);
  const [syncActionBusy, setSyncActionBusy] = useState(false);
  const [localToast, setLocalToast] = useState<string | null>(null);
  const localToastTimerRef = useRef<number | null>(null);

  const [draftAppKey, setDraftAppKey] = useState(DEFAULT_DROPBOX_APP_KEY);
  const [draftDropboxName, setDraftDropboxName] = useState('');
  const [draftOneDriveName, setDraftOneDriveName] = useState('');
  const [draftOneDriveClientId, setDraftOneDriveClientId] = useState(DEFAULT_ONEDRIVE_CLIENT_ID);
  const [editingOneDriveId, setEditingOneDriveId] = useState<string | null>(null);
  const [draftOneDriveBooksRoot, setDraftOneDriveBooksRoot] = useState<OneDriveBooksRoot>('app');
  const [draftOneDriveSubfolder, setDraftOneDriveSubfolder] = useState('');
  const [draftOneDriveCanWriteBooks, setDraftOneDriveCanWriteBooks] = useState(false);
  const [oneDriveAuthBusy, setOneDriveAuthBusy] = useState(false);
  const [draftSubfolder, setDraftSubfolder] = useState('');
  const [connectError, setConnectError] = useState<string | null>(null);

  const [editingWebDavId, setEditingWebDavId] = useState<string | null>(null);
  const [wdName, setWdName] = useState('');
  const [wdUrl, setWdUrl] = useState('');
  const [wdRootPath, setWdRootPath] = useState('');
  const [wdUsername, setWdUsername] = useState('');
  const [wdPassword, setWdPassword] = useState('');
  const [wdReadOnly, setWdReadOnly] = useState(false);
  const [wdTesting, setWdTesting] = useState(false);
  const [wdTestSuccess, setWdTestSuccess] = useState<string | null>(null);
  const [wdError, setWdError] = useState<string | null>(null);

  const [editingDropboxId, setEditingDropboxId] = useState<string | null>(null);
  const [dbEditName, setDbEditName] = useState('');
  const [dbEditAppKey, setDbEditAppKey] = useState(DEFAULT_DROPBOX_APP_KEY);
  const [dbEditSubfolder, setDbEditSubfolder] = useState('');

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

  useOverlayBackHandler(open, () => {
    if (syncActionBusy || oneDriveAuthBusy) return;
    if (pendingSwitch) {
      cancelPendingSwitch();
    } else if (viewMode !== 'list') {
      setViewMode('list');
      setEditingWebDavId(null);
      setEditingDropboxId(null);
    } else {
      onClose();
    }
  });

  useEffect(() => {
    if (!open) {
      setViewMode('list');
      setEditingWebDavId(null);
      setEditingDropboxId(null);
      setPendingSwitch(null);
      setDisconnectTarget(null);
      setSyncActionBusy(false);
      setConnectError(null);
      setWdError(null);
      setWdTestSuccess(null);
      return;
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !disconnectTarget) {
        e.preventDefault();
        e.stopPropagation();
        if (syncActionBusy || oneDriveAuthBusy) return;
        if (pendingSwitch) {
          cancelPendingSwitch();
        } else if (viewMode !== 'list') {
          setViewMode('list');
          setEditingWebDavId(null);
          setEditingDropboxId(null);
        } else {
          onClose();
        }
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [
    open,
    onClose,
    viewMode,
    pendingSwitch,
    syncActionBusy,
    oneDriveAuthBusy,
    disconnectTarget,
    cancelPendingSwitch,
  ]);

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

  if (!open) return null;

  const startDropboxOAuth = async (params: {
    sourceId: string;
    appKey: string;
    booksSubfolder: string;
    displayName?: string;
  }) => {
    setConnectError(null);
    try {
      const req = await connStore.createPendingDropboxAuth({
        sourceId: params.sourceId,
        appKey: params.appKey,
        booksSubfolder: params.booksSubfolder,
        displayName:
          params.displayName?.trim() ||
          (params.booksSubfolder ? `Dropbox (${params.booksSubfolder})` : 'Dropbox'),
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

  const formatOneDriveError = (err: unknown, editing = false) => {
    const codes = getOneDriveAuthErrorCodes(err);
    console.warn(
      editing
        ? '[OneDrive] Could not update connection'
        : '[OneDrive] Could not start Microsoft sign-in',
      {
        ...codes,
        redirectUri: computeRuntimeRedirectUri(),
        ...(err instanceof CloudStorageError ? { cloudCode: err.code, status: err.status } : {}),
      }
    );
    return err instanceof CloudStorageError || err instanceof TypeError
      ? formatCloudError(err, t)
      : t(editing ? 'library.onedriveSaveFailed' : 'library.onedriveLoginFailed', {
          code: codes.microsoftCode ? ` (${codes.microsoftCode})` : '',
        });
  };

  const startOneDriveOAuth = async ({
    clientId: rawClientId,
    booksSubfolder,
    ...options
  }: {
    clientId: string;
    booksSubfolder: string;
    sourceId?: string;
    booksRoot?: OneDriveBooksRoot;
    canWriteBooks?: boolean;
    displayName?: string;
  }) => {
    if (oneDriveAuthBusy) return;
    const showError = options.sourceId ? emitToast : setConnectError;
    setConnectError(null);
    const clientId = rawClientId.trim();
    if (!isOneDriveClientId(clientId)) {
      const reason = !clientId
        ? 'missing_client_id'
        : clientId.length !== 36
          ? 'invalid_length'
          : 'invalid_format';
      console.warn('[OneDrive] Client ID validation failed', {
        reason,
        length: clientId.length,
        expectedLength: 36,
        groupLengths: clientId.split('-').map((part) => part.length),
      });
      showError(
        reason === 'invalid_length'
          ? t('library.onedriveClientIdLength', { length: clientId.length })
          : t(
              reason === 'missing_client_id'
                ? 'library.onedriveClientIdRequired'
                : 'library.onedriveClientIdFormat'
            )
      );
      return;
    }

    setOneDriveAuthBusy(true);
    try {
      await connStore.createPendingOneDriveAuth({
        clientId,
        booksSubfolder: options.sourceId ? booksSubfolder : booksSubfolder.trim(),
        ...options,
      });
    } catch (err) {
      showError(formatOneDriveError(err));
    } finally {
      setOneDriveAuthBusy(false);
    }
  };

  const openEditOneDriveForm = (conn: OneDriveConnectionConfig) => {
    setEditingOneDriveId(conn.sourceId);
    setDraftOneDriveClientId(conn.clientId);
    setDraftOneDriveName(conn.displayName);
    setDraftOneDriveBooksRoot(conn.booksRoot ?? 'drive');
    setDraftOneDriveSubfolder(conn.booksSubfolder);
    setDraftOneDriveCanWriteBooks(conn.canWriteBooks === true);
    setConnectError(null);
    setViewMode('edit-onedrive');
  };

  const handleSaveOneDriveEdit = async (sourceId: string) => {
    if (oneDriveAuthBusy) return;
    setConnectError(null);
    setOneDriveAuthBusy(true);
    try {
      const outcome = await connStore.updateOneDriveConnection({
        sourceId,
        booksRoot: draftOneDriveBooksRoot,
        booksSubfolder: draftOneDriveSubfolder.trim(),
        canWriteBooks: draftOneDriveBooksRoot === 'drive' && draftOneDriveCanWriteBooks,
        clientId: draftOneDriveClientId.trim(),
        displayName: draftOneDriveName.trim(),
      });
      if (outcome === 'saved') setViewMode('list');
    } catch (err) {
      setConnectError(formatOneDriveError(err, true));
    } finally {
      setOneDriveAuthBusy(false);
    }
  };

  const resetWebDavDraft = () => {
    setEditingWebDavId(null);
    setWdName('');
    setWdUrl('');
    setWdRootPath('');
    setWdUsername('');
    setWdPassword('');
    setWdReadOnly(false);
    setWdError(null);
    setWdTestSuccess(null);
  };

  const openAddConnectionView = () => {
    setConnectError(null);
    setDraftDropboxName('');
    setDraftSubfolder('Books');
    setDraftOneDriveName('');
    resetWebDavDraft();
    setDraftOneDriveClientId(DEFAULT_ONEDRIVE_CLIENT_ID);
    setDraftOneDriveBooksRoot('app');
    setDraftOneDriveSubfolder('');
    setDraftOneDriveCanWriteBooks(false);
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
    setWdReadOnly(Boolean(conn.readOnly));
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

  const openEditDropboxForm = (conn: DropboxConnectionConfig) => {
    setConnectError(null);
    setEditingDropboxId(conn.sourceId);
    setDbEditName(conn.displayName);
    setDbEditAppKey(conn.appKey);
    setDbEditSubfolder(conn.booksSubfolder);
    setViewMode('edit-dropbox');
  };

  const handleSaveDropboxEdit = () => {
    if (!editingDropboxId) return;
    setConnectError(null);
    const cleanedKey = dbEditAppKey.trim() || DEFAULT_DROPBOX_APP_KEY;
    if (!cleanedKey) {
      setConnectError(t('library.dropboxAppKeyHint'));
      return;
    }
    const cleanedSubfolder = dbEditSubfolder.trim().replace(/^\/+|\/+$/g, '');
    const saved = connStore.upsertDropboxConnection({
      sourceId: editingDropboxId,
      displayName:
        dbEditName.trim() || (cleanedSubfolder ? `Dropbox (${cleanedSubfolder})` : 'Dropbox'),
      appKey: cleanedKey,
      booksSubfolder: cleanedSubfolder,
    });
    void connStore.persistCloudConfigForConnection(saved.sourceId);
    setViewMode('list');
    setEditingDropboxId(null);
  };

  const handleToggleMetadataCatalog = (
    conn: DropboxConnectionConfig | WebDavConnectionConfig | OneDriveConnectionConfig,
    enabled: boolean
  ) => {
    // Applies locally, records the flag into synced settings so other
    // devices learn it through the active SyncProvider, and persists the
    // source's own cloud-config.
    void connStore.setMetadataCatalogEnabled(conn.sourceId, enabled);
  };

  const renderMetadataCatalogControls = (conn: (typeof connState.connections)[number]) => (
    <div class="cloud-conn-catalog-row">
      <label class="checkbox-row">
        <input
          type="checkbox"
          data-testid={`catalog-toggle-${conn.sourceId}`}
          checked={Boolean(conn.metadataCatalogEnabled)}
          onChange={(e) =>
            handleToggleMetadataCatalog(conn, (e.currentTarget as HTMLInputElement).checked)
          }
        />
        <span>{t('library.metadataCatalogToggle')}</span>
      </label>
      <div class="muted" style={{ fontSize: '0.75rem' }}>
        {t('library.metadataCatalogHint')}
      </div>
      {conn.metadataCatalogEnabled ? (
        <div style={{ marginTop: '6px' }}>
          <MetadataCatalogScanControl sourceId={conn.sourceId} onStatusMessage={emitToast} />
        </div>
      ) : null}
    </div>
  );

  const handleSaveWebDav = async () => {
    setWdError(null);
    setWdTestSuccess(null);
    const payload = buildValidatedWebDavPayload();
    if (!payload) return;
    const wasNew = !editingWebDavId;
    const saved = connStore.upsertWebDavConnection({
      sourceId: editingWebDavId ?? undefined,
      displayName: payload.displayName,
      baseUrl: payload.baseUrl,
      booksRootPath: payload.booksRootPath,
      auth: payload.auth,
      enabled: true,
      readOnly: wdReadOnly,
    });
    setViewMode('list');
    setEditingWebDavId(null);
    if (wasNew && !payload.booksRootPath.trim()) {
      const cfg = await connStore.applyRemoteCloudConfig(saved.sourceId, {
        allowAutoApplySubfolder: true,
      });
      if (cfg.appliedSubfolder) {
        emitToast(t('library.cloudConfigApplied', { folder: cfg.appliedSubfolder }));
      } else if (cfg.found) {
        emitToast(t('library.cloudConfigAppliedRoot'));
      }
    } else {
      void connStore.persistCloudConfigForConnection(saved.sourceId);
    }
  };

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

  const handleRemoveConnection = async (sourceId: string) => {
    if (syncActionBusy) return;
    const wasActiveSync = connState.activeSyncSourceId === sourceId;
    await connStore.removeConnection(sourceId);
    if (wasActiveSync) {
      await getCloudSyncEngine()?.notifySyncBackendChanged(null);
      emitToast(t('library.syncDisabledKeptLocalToast'));
    }
  };

  const pendingTargetConn = pendingSwitch
    ? connStore.getConnection(pendingSwitch.targetId)
    : undefined;
  const showWebDavSection =
    viewMode === 'edit-webdav' || (viewMode === 'add' && selectedProviderType === 'webdav');

  const oneDriveEditId = viewMode === 'edit-onedrive' ? editingOneDriveId : null;

  const dropboxEditConnRaw = connState.connections.find((c) => c.sourceId === editingDropboxId);
  const dropboxEditConn =
    dropboxEditConnRaw?.providerType === 'dropbox' ? dropboxEditConnRaw : undefined;
  const webDavEditConnRaw = connState.connections.find((c) => c.sourceId === editingWebDavId);
  const webDavEditConn =
    webDavEditConnRaw?.providerType === 'webdav' ? webDavEditConnRaw : undefined;
  const oneDriveEditConnRaw = connState.connections.find((c) => c.sourceId === oneDriveEditId);
  const oneDriveEditConn =
    oneDriveEditConnRaw?.providerType === 'onedrive' ? oneDriveEditConnRaw : undefined;
  const oneDriveEditReadOnly = Boolean(
    oneDriveEditConn &&
    (oneDriveEditConn.booksRoot ?? 'drive') === 'drive' &&
    !oneDriveEditConn.canWriteBooks
  );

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
          {viewMode === 'list' ? (
            <>
              <div class="cloud-conn-toolbar">
                <label class="settings-field cloud-conn-toolbar-field">
                  <span class="muted" style={{ fontSize: '0.82rem' }}>
                    {t('library.syncBackendLabel')}
                  </span>
                  <select
                    ref={syncSelectRef}
                    class="select-control"
                    data-testid="drawer-sync-backend-select"
                    disabled={syncActionBusy}
                    value={connState.activeSyncSourceId ?? ''}
                    onChange={(e) => {
                      const val = (e.target as HTMLSelectElement).value;
                      void handleRequestSyncBackendChange(val || null);
                    }}
                  >
                    <option value="">{t('library.syncBackendNone')}</option>
                    {connState.connections.map((conn) => (
                      <option key={conn.sourceId} value={conn.sourceId}>
                        {conn.displayName}
                        {conn.providerType === 'dropbox'
                          ? ` (${conn.accountId?.replace(/^dbid:/, '') ?? conn.accountLabel ?? conn.sourceId})`
                          : conn.providerType === 'webdav'
                            ? ` (${getWebDavHostLabel(conn.baseUrl)})`
                            : ''}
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
                    const isWebDav = conn.providerType === 'webdav';
                    const isDropbox = conn.providerType === 'dropbox';
                    const isOneDrive = conn.providerType === 'onedrive';
                    const oneDriveBooksRoot = isOneDrive ? (conn.booksRoot ?? 'drive') : undefined;
                    const oneDriveReadOnly =
                      isOneDrive && oneDriveBooksRoot === 'drive' && !conn.canWriteBooks;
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
                            ) : isDropbox ? (
                              <DropboxIcon className="ui-icon" />
                            ) : (
                              <CloudIcon className="ui-icon" />
                            )}
                            <span>{conn.displayName}</span>
                          </span>
                          <span
                            style={{
                              display: 'inline-flex',
                              alignItems: 'center',
                              gap: '4px',
                              flexWrap: 'wrap',
                            }}
                          >
                            <span class="provider-capability-badge">
                              {t('library.capabilityBooksSync')}
                            </span>
                            {(oneDriveReadOnly || (isWebDav && conn.readOnly)) && (
                              <span
                                class="badge"
                                data-testid={`conn-readonly-badge-${conn.sourceId}`}
                              >
                                {t(
                                  isOneDrive
                                    ? 'library.onedriveBooksReadOnly'
                                    : 'library.webdavReadOnlyBadge'
                                )}
                              </span>
                            )}
                          </span>
                        </div>
                        <div class="muted" style={{ fontSize: '0.8rem', overflowWrap: 'anywhere' }}>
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
                              {isDropbox && (conn.accountId || conn.accountLabel)
                                ? ` • ${conn.accountId?.replace(/^dbid:/, '') ?? conn.accountLabel}`
                                : ''}
                              {oneDriveBooksRoot &&
                                ` • ${t(oneDriveBooksRoot === 'app' ? 'library.onedriveBooksRootApp' : 'library.onedriveBooksRootDrive')}`}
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
                          ) : isDropbox ? (
                            <>
                              <button
                                type="button"
                                class="nav-btn"
                                data-testid={`edit-dropbox-${conn.sourceId}`}
                                style={{ fontSize: '0.8rem', padding: '4px 10px' }}
                                onClick={() => openEditDropboxForm(conn)}
                              >
                                {t('library.edit')}
                              </button>
                            </>
                          ) : isOneDrive ? (
                            <button
                              type="button"
                              class="nav-btn"
                              data-testid={`edit-onedrive-${conn.sourceId}`}
                              style={{ fontSize: '0.8rem', padding: '4px 10px' }}
                              disabled={oneDriveAuthBusy}
                              onClick={() => openEditOneDriveForm(conn)}
                            >
                              {t('library.edit')}
                            </button>
                          ) : null}
                          <button
                            type="button"
                            class="nav-btn"
                            data-testid={`remove-conn-${conn.sourceId}`}
                            style={{ fontSize: '0.8rem', padding: '4px 10px' }}
                            onClick={() =>
                              setDisconnectTarget({
                                sourceId: conn.sourceId,
                                name: conn.displayName,
                              })
                            }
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
                  disabled={oneDriveAuthBusy}
                  onClick={() => {
                    setViewMode('list');
                    setEditingWebDavId(null);
                    setEditingDropboxId(null);
                  }}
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

              {viewMode === 'edit-dropbox' && editingDropboxId && (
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
                        onInput={(e) =>
                          setDbEditAppKey((e.currentTarget as HTMLInputElement).value)
                        }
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
                      onInput={(e) =>
                        setDbEditSubfolder((e.currentTarget as HTMLInputElement).value)
                      }
                    />
                  </label>
                  {dropboxEditConn && renderMetadataCatalogControls(dropboxEditConn)}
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
                        {authStatusMap[dropboxEditConn.sourceId]
                          ? t('library.reconnect')
                          : t('library.connect')}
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
                </div>
              )}

              {viewMode === 'add' && (
                <div class="cloud-conn-card" style={{ marginBottom: '10px' }}>
                  <label class="settings-field">
                    <span>{t('library.providerTypeLabel')}</span>
                    <select
                      class="select-control"
                      data-testid="add-provider-type-select"
                      disabled={oneDriveAuthBusy}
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
              )}

              {viewMode === 'add' && selectedProviderType === 'dropbox' && (
                <div class="cloud-conn-card" data-testid="add-dropbox-form">
                  <label class="settings-field">
                    <span>{t('library.webdavName')}</span>
                    <input
                      type="text"
                      class="text-input"
                      data-testid="dropbox-name-input"
                      value={draftDropboxName}
                      placeholder="Dropbox"
                      onInput={(e) =>
                        setDraftDropboxName((e.currentTarget as HTMLInputElement).value)
                      }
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
                          existingCount === 0
                            ? 'dropbox:default'
                            : `dropbox:acct_${Date.now().toString(36)}`;
                        void startDropboxOAuth({
                          sourceId: newSourceId,
                          appKey: draftAppKey,
                          booksSubfolder: draftSubfolder,
                          ...(draftDropboxName.trim()
                            ? { displayName: draftDropboxName.trim() }
                            : {}),
                        });
                      }}
                    >
                      {t('library.connect')}
                    </button>
                  </div>
                </div>
              )}

              {(oneDriveEditId || (viewMode === 'add' && selectedProviderType === 'onedrive')) && (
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
                        ...(draftOneDriveName.trim()
                          ? { displayName: draftOneDriveName.trim() }
                          : {}),
                        ...(draftOneDriveBooksRoot === 'drive' && draftOneDriveCanWriteBooks
                          ? { canWriteBooks: true }
                          : {}),
                      });
                    }
                  }}
                >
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
                        setDraftOneDriveBooksRoot(
                          e.currentTarget.value === 'drive' ? 'drive' : 'app'
                        );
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
                      <div
                        id="onedrive-form-write-permission"
                        class="muted"
                        style={{ fontSize: '0.75rem' }}
                      >
                        {t('library.onedriveWritePermissionHint')}
                      </div>
                    </>
                  )}
                  {oneDriveEditConn && (
                    <>
                      <div
                        style={{ display: 'flex', gap: '8px', marginTop: '10px', flexWrap: 'wrap' }}
                      >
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
                          {authStatusMap[oneDriveEditConn.sourceId]
                            ? t('library.reconnect')
                            : t('library.connect')}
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
                      {renderMetadataCatalogControls(oneDriveEditConn)}
                    </>
                  )}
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
                      data-testid={
                        oneDriveEditId ? 'onedrive-save-edit-submit' : 'onedrive-connect-submit'
                      }
                      disabled={oneDriveAuthBusy}
                    >
                      {t(oneDriveEditId ? 'library.saveConnectionChanges' : 'library.connect')}
                    </button>
                  </div>
                </form>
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
                  <label class="checkbox-row" style={{ marginTop: '8px' }}>
                    <input
                      type="checkbox"
                      data-testid="webdav-readonly-checkbox"
                      checked={wdReadOnly}
                      onChange={(e) => setWdReadOnly((e.currentTarget as HTMLInputElement).checked)}
                    />
                    <span>{t('library.webdavReadOnlyLabel')}</span>
                  </label>
                  {webDavEditConn && renderMetadataCatalogControls(webDavEditConn)}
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

      {pendingSwitch && (
        <div
          class="modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label={t('library.switchSyncTitle')}
          data-testid="sync-switch-dialog"
          onClick={(e) => {
            if (e.target === e.currentTarget && !syncActionBusy) cancelPendingSwitch();
          }}
        >
          <div class="modal-dialog card confirm-modal-dialog">
            <div class="modal-header-row">
              <strong>{t('library.switchSyncTitle')}</strong>
              <button
                type="button"
                class="nav-btn"
                aria-label={t('common.cancel')}
                disabled={syncActionBusy}
                onClick={cancelPendingSwitch}
              >
                ×
              </button>
            </div>
            <p class="confirm-dialog-message">
              {t(
                pendingSwitch.mode === 'empty-remote'
                  ? 'library.switchSyncBodyEmptyRemote'
                  : 'library.switchSyncBodyPopulatedRemote',
                {
                  target: pendingTargetConn?.displayName ?? pendingSwitch.targetId,
                }
              )}
            </p>
            {pendingSwitch.mode === 'empty-remote' ? (
              <div class="sync-switch-actions">
                <div>
                  <button
                    type="button"
                    class="primary-btn"
                    style={{ width: '100%', textAlign: 'left' }}
                    data-testid="sync-switch-upload-local-btn"
                    disabled={syncActionBusy}
                    onClick={() => void handleConfirmPendingSwitch('upload-local')}
                  >
                    {t('library.switchSyncUploadLocalBtn')}
                  </button>
                  <p class="sync-switch-option-hint">
                    {t('library.switchSyncUploadLocalHint', {
                      target: pendingTargetConn?.displayName ?? pendingSwitch.targetId,
                    })}
                  </p>
                </div>
                <div>
                  <button
                    type="button"
                    class="nav-btn"
                    style={{ width: '100%', textAlign: 'left' }}
                    data-testid="sync-switch-start-empty-btn"
                    disabled={syncActionBusy}
                    onClick={() => void handleConfirmPendingSwitch('start-empty')}
                  >
                    {t('library.switchSyncStartEmptyBtn')}
                  </button>
                  <p class="sync-switch-option-hint">
                    {t('library.switchSyncStartEmptyHint', {
                      target: pendingTargetConn?.displayName ?? pendingSwitch.targetId,
                    })}
                  </p>
                </div>
                <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: '4px' }}>
                  <button
                    type="button"
                    class="nav-btn"
                    data-testid="sync-switch-cancel-btn"
                    disabled={syncActionBusy}
                    onClick={cancelPendingSwitch}
                  >
                    {t('common.cancel')}
                  </button>
                </div>
              </div>
            ) : (
              <div class="sync-switch-actions">
                <div>
                  <button
                    type="button"
                    class="primary-btn"
                    style={{ width: '100%', textAlign: 'left' }}
                    data-testid="sync-switch-merge-btn"
                    disabled={syncActionBusy}
                    onClick={() => void handleConfirmPendingSwitch('merge')}
                  >
                    {t('library.switchSyncMergeBtn')}
                  </button>
                  <p class="sync-switch-option-hint">
                    {t('library.switchSyncMergeHint', {
                      target: pendingTargetConn?.displayName ?? pendingSwitch.targetId,
                    })}
                  </p>
                </div>
                <div>
                  <button
                    type="button"
                    class="nav-btn"
                    style={{ width: '100%', textAlign: 'left' }}
                    data-testid="sync-switch-use-local-btn"
                    disabled={syncActionBusy}
                    onClick={() => void handleConfirmPendingSwitch('use-local')}
                  >
                    {t('library.switchSyncUseLocalBtn')}
                  </button>
                  <p class="sync-switch-option-hint">
                    {t('library.switchSyncUseLocalHint', {
                      target: pendingTargetConn?.displayName ?? pendingSwitch.targetId,
                    })}
                  </p>
                </div>
                <div>
                  <button
                    type="button"
                    class="nav-btn"
                    style={{ width: '100%', textAlign: 'left' }}
                    data-testid="sync-switch-use-cloud-btn"
                    disabled={syncActionBusy}
                    onClick={() => void handleConfirmPendingSwitch('use-cloud')}
                  >
                    {t('library.switchSyncUseCloudBtn')}
                  </button>
                  <p class="sync-switch-option-hint">
                    {t('library.switchSyncUseCloudHint', {
                      target: pendingTargetConn?.displayName ?? pendingSwitch.targetId,
                    })}
                  </p>
                </div>
                <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: '4px' }}>
                  <button
                    type="button"
                    class="nav-btn"
                    data-testid="sync-switch-cancel-btn"
                    disabled={syncActionBusy}
                    onClick={cancelPendingSwitch}
                  >
                    {t('common.cancel')}
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {disconnectTarget && (
        <ConfirmDialog
          title={t('library.disconnect')}
          message={t(
            connState.activeSyncSourceId === disconnectTarget.sourceId
              ? 'library.disconnectSyncConfirm'
              : 'library.disconnectConfirm',
            { name: disconnectTarget.name }
          )}
          confirmLabel={t('library.disconnect')}
          cancelLabel={t('common.cancel')}
          confirmDanger
          onCancel={() => setDisconnectTarget(null)}
          onConfirm={async () => {
            if (disconnecting.current || syncActionBusy) return;
            disconnecting.current = true;
            setDisconnectTarget(null);
            try {
              await handleRemoveConnection(disconnectTarget.sourceId);
            } catch (error) {
              emitToast(formatCloudError(error, t));
            } finally {
              disconnecting.current = false;
            }
          }}
        />
      )}

      {!onNotify && localToast && (
        <div class="reader-toast" role="status" data-testid="cloud-conn-toast">
          {localToast}
        </div>
      )}
    </div>
  );
}
