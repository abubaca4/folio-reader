import { useState } from 'preact/hooks';
import { useI18n } from '@/i18n';
import {
  CloudStorageError,
  DEFAULT_DROPBOX_APP_KEY,
  type DropboxConnectionConfig,
  formatCloudError,
} from '@/storage';
import type { ProviderEditorOptions } from './connectionDialogTypes';

export function useDropboxConnection({
  connStore,
  setViewMode,
  setConnectError,
}: ProviderEditorOptions) {
  const { t } = useI18n();
  const [draftAppKey, setDraftAppKey] = useState(DEFAULT_DROPBOX_APP_KEY);
  const [draftDropboxName, setDraftDropboxName] = useState('');
  const [draftSubfolder, setDraftSubfolder] = useState('');
  const [editingDropboxId, setEditingDropboxId] = useState<string | null>(null);
  const [dbEditName, setDbEditName] = useState('');
  const [dbEditAppKey, setDbEditAppKey] = useState(DEFAULT_DROPBOX_APP_KEY);
  const [dbEditSubfolder, setDbEditSubfolder] = useState('');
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

  const resetDropboxDraft = () => {
    setDraftDropboxName('');
    setDraftSubfolder('Books');
  };
  return {
    draftAppKey,
    setDraftAppKey,
    draftDropboxName,
    setDraftDropboxName,
    draftSubfolder,
    setDraftSubfolder,
    editingDropboxId,
    setEditingDropboxId,
    dbEditName,
    setDbEditName,
    dbEditAppKey,
    setDbEditAppKey,
    dbEditSubfolder,
    setDbEditSubfolder,
    startDropboxOAuth,
    openEditDropboxForm,
    handleSaveDropboxEdit,
    resetDropboxDraft,
  };
}
