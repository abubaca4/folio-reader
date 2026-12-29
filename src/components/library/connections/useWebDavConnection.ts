import { useState } from 'preact/hooks';
import { useI18n } from '@/i18n';
import {
  CloudStorageError,
  formatCloudError,
  isBlockedMixedContentWebDavUrl,
  type WebDavAuthConfig,
  type WebDavConnectionConfig,
} from '@/storage';
import type { ProviderEditorOptions } from './connectionDialogTypes';

export function useWebDavConnection({ connStore, setViewMode, emitToast }: ProviderEditorOptions) {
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

  const buildValidatedWebDavPayload = useWebDavValidation({
    wdUrl,
    wdUsername,
    wdPassword,
    wdRootPath,
    wdName,
    setWdError,
  });
  const commands = useWebDavCommands({
    connStore,
    setViewMode,
    emitToast,
    buildValidatedWebDavPayload,
    editingWebDavId,
    wdReadOnly,
    setEditingWebDavId,
    setWdError,
    setWdTestSuccess,
    setWdTesting,
  });
  return {
    editingWebDavId,
    setEditingWebDavId,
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
    wdTesting,
    wdTestSuccess,
    setWdTestSuccess,
    wdError,
    setWdError,
    resetWebDavDraft,
    openEditWebDavForm,
    ...commands,
  };
}

function useWebDavValidation({
  wdUrl,
  wdUsername,
  wdPassword,
  wdRootPath,
  wdName,
  setWdError,
}: {
  wdUrl: string;
  wdUsername: string;
  wdPassword: string;
  wdRootPath: string;
  wdName: string;
  setWdError: (message: string | null) => void;
}) {
  const { t } = useI18n();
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

  return buildValidatedWebDavPayload;
}

function useWebDavCommands({
  connStore,
  setViewMode,
  emitToast,
  buildValidatedWebDavPayload,
  editingWebDavId,
  wdReadOnly,
  setEditingWebDavId,
  setWdError,
  setWdTestSuccess,
  setWdTesting,
}: Omit<ProviderEditorOptions, 'setConnectError'> & {
  buildValidatedWebDavPayload: ReturnType<typeof useWebDavValidation>;
  editingWebDavId: string | null;
  wdReadOnly: boolean;
  setEditingWebDavId: (source: string | null) => void;
  setWdError: (error: string | null) => void;
  setWdTestSuccess: (success: string | null) => void;
  setWdTesting: (testing: boolean) => void;
}) {
  const { t } = useI18n();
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

  return { handleTestWebDav, handleSaveWebDav };
}
