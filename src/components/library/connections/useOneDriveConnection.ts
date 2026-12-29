import type { OneDriveConnectionConfig } from '@/storage/onedrive/config';
import { useState } from 'preact/hooks';
import { useI18n } from '@/i18n';
import {
  CloudStorageError,
  computeRuntimeRedirectUri,
  DEFAULT_ONEDRIVE_CLIENT_ID,
  formatCloudError,
  getOneDriveAuthErrorCodes,
  isOneDriveClientId,
} from '@/storage';
import type { ProviderEditorOptions } from './connectionDialogTypes';

type OneDriveBooksRoot = 'app' | 'drive';
export function useOneDriveConnection(options: ProviderEditorOptions) {
  const { connStore, setViewMode, setConnectError } = options;
  const { t } = useI18n();
  const [draftOneDriveName, setDraftOneDriveName] = useState('');
  const [draftOneDriveClientId, setDraftOneDriveClientId] = useState(DEFAULT_ONEDRIVE_CLIENT_ID);
  const [editingOneDriveId, setEditingOneDriveId] = useState<string | null>(null);
  const [draftOneDriveBooksRoot, setDraftOneDriveBooksRoot] = useState<OneDriveBooksRoot>('app');
  const [draftOneDriveSubfolder, setDraftOneDriveSubfolder] = useState('');
  const [draftOneDriveCanWriteBooks, setDraftOneDriveCanWriteBooks] = useState(false);
  const [oneDriveAuthBusy, setOneDriveAuthBusy] = useState(false);
  const startOneDriveOAuth = useOneDriveOAuth(options, oneDriveAuthBusy, setOneDriveAuthBusy);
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
      setConnectError(formatOneDriveError(t, err, true));
    } finally {
      setOneDriveAuthBusy(false);
    }
  };

  const resetOneDriveDraft = () => {
    setDraftOneDriveName('');
    setDraftOneDriveClientId(DEFAULT_ONEDRIVE_CLIENT_ID);
    setDraftOneDriveBooksRoot('app');
    setDraftOneDriveSubfolder('');
    setDraftOneDriveCanWriteBooks(false);
  };
  return {
    draftOneDriveName,
    setDraftOneDriveName,
    draftOneDriveClientId,
    setDraftOneDriveClientId,
    editingOneDriveId,
    draftOneDriveBooksRoot,
    setDraftOneDriveBooksRoot,
    draftOneDriveSubfolder,
    setDraftOneDriveSubfolder,
    draftOneDriveCanWriteBooks,
    setDraftOneDriveCanWriteBooks,
    oneDriveAuthBusy,
    startOneDriveOAuth,
    openEditOneDriveForm,
    handleSaveOneDriveEdit,
    resetOneDriveDraft,
  };
}
function useOneDriveOAuth(
  { connStore, emitToast, setConnectError }: ProviderEditorOptions,
  oneDriveAuthBusy: boolean,
  setOneDriveAuthBusy: (busy: boolean) => void
) {
  const { t } = useI18n();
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

    const validationError = validateClientId(t, clientId);
    if (validationError) return showError(validationError);
    setOneDriveAuthBusy(true);
    try {
      await connStore.createPendingOneDriveAuth({
        clientId,
        booksSubfolder: options.sourceId ? booksSubfolder : booksSubfolder.trim(),
        ...options,
      });
    } catch (err) {
      showError(formatOneDriveError(t, err));
    } finally {
      setOneDriveAuthBusy(false);
    }
  };

  return startOneDriveOAuth;
}

function validateClientId(t: ReturnType<typeof useI18n>['t'], clientId: string) {
  if (isOneDriveClientId(clientId)) return null;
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
  return reason === 'invalid_length'
    ? t('library.onedriveClientIdLength', { length: clientId.length })
    : t(
        reason === 'missing_client_id'
          ? 'library.onedriveClientIdRequired'
          : 'library.onedriveClientIdFormat'
      );
}

function formatOneDriveError(t: ReturnType<typeof useI18n>['t'], err: unknown, editing = false) {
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
}
