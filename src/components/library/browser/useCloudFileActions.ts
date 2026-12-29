import { useEffect, useRef, useState } from 'preact/hooks';
import { useI18n } from '@/i18n';
import { useOverlayBackHandler } from '@/router/overlayHistory';
import { evictDirectoryCachePrefix, formatCloudError, validateCloudEntryName } from '@/storage';
import { type BookSourceProvider, type CloudFileEntry } from '@/storage/providers';
import { updateLocalMetadataCatalogOnDeleteOrRename } from '@/sync';
import type { Dispatch, StateUpdater } from 'preact/hooks';
import type { useCloudDirectory } from './useCloudDirectory';

export function useCloudFileActions({
  directory,
  sourceProvider,
  canWrite,
  setCatalogStatusMsg,
}: {
  directory: ReturnType<typeof useCloudDirectory>;
  sourceProvider: BookSourceProvider;
  canWrite: boolean;
  setCatalogStatusMsg: Dispatch<StateUpdater<string | null>>;
}) {
  const { currentPath, loadDirectory, setErrorMsg } = directory;
  const [writeOpBusy, setWriteOpBusy] = useState(false);
  const [downloadFolder, setDownloadFolder] = useState<CloudFileEntry | null>(null);
  const [showNewFolderModal, setShowNewFolderModal] = useState(false);
  const [newFolderDraft, setNewFolderDraft] = useState('');
  const [newFolderError, setNewFolderError] = useState<string | null>(null);
  const [menuEntry, setMenuEntry] = useState<CloudFileEntry | null>(null);
  const [renameTarget, setRenameTarget] = useState<CloudFileEntry | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const [renameError, setRenameError] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<CloudFileEntry | null>(null);
  const newFolderInputRef = useRef<HTMLInputElement>(null);
  const renameInputRef = useRef<HTMLInputElement>(null);

  useCloudActionOverlays({
    showNewFolderModal,
    renameTarget,
    menuEntry,
    setRenameTarget,
    setShowNewFolderModal,
    setMenuEntry,
    newFolderInputRef,
    renameInputRef,
  });
  const openNewFolderDialog = () => {
    setNewFolderError(null);
    setNewFolderDraft('');
    setShowNewFolderModal(true);
  };
  const entryOperations = useEntryOperations({
    sourceProvider,
    canWrite,
    currentPath,
    loadDirectory,
    setCatalogStatusMsg,
    setErrorMsg,
    setWriteOpBusy,
    newFolderDraft,
    setNewFolderError,
    setShowNewFolderModal,
    setNewFolderDraft,
    renameTarget,
    renameDraft,
    setRenameError,
    setRenameTarget,
    deleteTarget,
    setDeleteTarget,
  });
  const openRenameDialogFor = (entry: CloudFileEntry) => {
    setMenuEntry(null);
    setRenameError(null);
    setRenameDraft(entry.name);
    setRenameTarget(entry);
  };

  return {
    writeOpBusy,
    downloadFolder,
    setDownloadFolder,
    showNewFolderModal,
    setShowNewFolderModal,
    newFolderDraft,
    setNewFolderDraft,
    newFolderError,
    setNewFolderError,
    menuEntry,
    setMenuEntry,
    renameTarget,
    setRenameTarget,
    renameDraft,
    setRenameDraft,
    renameError,
    setRenameError,
    deleteTarget,
    setDeleteTarget,
    newFolderInputRef,
    renameInputRef,
    openNewFolderDialog,
    openRenameDialogFor,
    ...entryOperations,
  };
}

type EntryOperationOptions = Omit<
  {
    directory: ReturnType<typeof useCloudDirectory>;
    sourceProvider: BookSourceProvider;
    canWrite: boolean;
    setCatalogStatusMsg: Dispatch<StateUpdater<string | null>>;
  },
  'directory'
> & {
  currentPath: string;
  loadDirectory: ReturnType<typeof useCloudDirectory>['loadDirectory'];
  setErrorMsg: Dispatch<StateUpdater<string | null>>;
  setWriteOpBusy: Dispatch<StateUpdater<boolean>>;
  newFolderDraft: string;
  setNewFolderError: Dispatch<StateUpdater<string | null>>;
  setShowNewFolderModal: Dispatch<StateUpdater<boolean>>;
  setNewFolderDraft: Dispatch<StateUpdater<string>>;
  renameTarget: CloudFileEntry | null;
  renameDraft: string;
  setRenameError: Dispatch<StateUpdater<string | null>>;
  setRenameTarget: Dispatch<StateUpdater<CloudFileEntry | null>>;
  deleteTarget: CloudFileEntry | null;
  setDeleteTarget: Dispatch<StateUpdater<CloudFileEntry | null>>;
};
type EntryOperationContext = Pick<
  EntryOperationOptions,
  | 'sourceProvider'
  | 'canWrite'
  | 'currentPath'
  | 'loadDirectory'
  | 'setCatalogStatusMsg'
  | 'setErrorMsg'
  | 'setWriteOpBusy'
>;

function useEntryOperations(options: EntryOperationOptions) {
  const { t } = useI18n();
  return {
    handleConfirmNewFolder: () => createFolder(options, t),
    handleConfirmRename: () => renameEntry(options, t),
    handleConfirmDelete: () => deleteEntry(options, t),
  };
}

async function createFolder(
  {
    sourceProvider,
    canWrite,
    currentPath,
    loadDirectory,
    setCatalogStatusMsg,
    setWriteOpBusy,
    newFolderDraft,
    setNewFolderError,
    setShowNewFolderModal,
    setNewFolderDraft,
  }: EntryOperationContext &
    Pick<
      EntryOperationOptions,
      'newFolderDraft' | 'setNewFolderError' | 'setShowNewFolderModal' | 'setNewFolderDraft'
    >,
  t: ReturnType<typeof useI18n>['t']
) {
  if (!canWrite || typeof sourceProvider.createFolder !== 'function') return;
  const valid = validateCloudEntryName(newFolderDraft);
  if (!valid) {
    setNewFolderError(t('library.invalidEntryName'));
    return;
  }
  setWriteOpBusy(true);
  setNewFolderError(null);
  try {
    await sourceProvider.createFolder(currentPath, valid);
    setShowNewFolderModal(false);
    setNewFolderDraft('');
    setCatalogStatusMsg(t('library.folderCreated', { name: valid }));
    await loadDirectory(currentPath, { explicitRefresh: true });
  } catch (err) {
    setNewFolderError(formatCloudError(err, t));
  } finally {
    setWriteOpBusy(false);
  }
}

async function renameEntry(
  {
    sourceProvider,
    canWrite,
    currentPath,
    loadDirectory,
    setCatalogStatusMsg,
    setWriteOpBusy,
    renameTarget,
    renameDraft,
    setRenameError,
    setRenameTarget,
  }: EntryOperationContext &
    Pick<
      EntryOperationOptions,
      'renameTarget' | 'renameDraft' | 'setRenameError' | 'setRenameTarget'
    >,
  t: ReturnType<typeof useI18n>['t']
) {
  if (!renameTarget || !canWrite || typeof sourceProvider.renameEntry !== 'function') return;
  const valid = validateCloudEntryName(renameDraft);
  if (!valid) {
    setRenameError(t('library.invalidEntryName'));
    return;
  }
  if (valid === renameTarget.name) {
    setRenameTarget(null);
    return;
  }
  setWriteOpBusy(true);
  setRenameError(null);
  try {
    const target = renameTarget;
    await sourceProvider.renameEntry(target.relativePath, valid, target.isFolder);
    if (target.isFolder) {
      await evictDirectoryCachePrefix(sourceProvider.sourceId, target.relativePath).catch(() => {});
    }
    await updateLocalMetadataCatalogOnDeleteOrRename({
      sourceId: sourceProvider.sourceId,
      entryPath: target.relativePath,
      isFolder: target.isFolder,
      newName: valid,
    }).catch(() => {});
    setRenameTarget(null);
    setCatalogStatusMsg(t('library.entryRenamed', { name: valid }));
    await loadDirectory(currentPath, { explicitRefresh: true });
  } catch (err) {
    setRenameError(formatCloudError(err, t));
  } finally {
    setWriteOpBusy(false);
  }
}

async function deleteEntry(
  {
    sourceProvider,
    canWrite,
    currentPath,
    loadDirectory,
    setCatalogStatusMsg,
    setWriteOpBusy,
    setErrorMsg,
    deleteTarget,
    setDeleteTarget,
  }: EntryOperationContext & Pick<EntryOperationOptions, 'deleteTarget' | 'setDeleteTarget'>,
  t: ReturnType<typeof useI18n>['t']
) {
  if (!deleteTarget || !canWrite || typeof sourceProvider.deleteEntry !== 'function') return;
  const target = deleteTarget;
  setWriteOpBusy(true);
  setErrorMsg(null);
  try {
    await sourceProvider.deleteEntry(target.relativePath, target.isFolder);
    if (target.isFolder) {
      await evictDirectoryCachePrefix(sourceProvider.sourceId, target.relativePath).catch(() => {});
    }
    await updateLocalMetadataCatalogOnDeleteOrRename({
      sourceId: sourceProvider.sourceId,
      entryPath: target.relativePath,
      isFolder: target.isFolder,
    }).catch(() => {});
    setDeleteTarget(null);
    setCatalogStatusMsg(t('library.entryDeleted', { name: target.name }));
    await loadDirectory(currentPath, { explicitRefresh: true });
  } catch (err) {
    setDeleteTarget(null);
    setErrorMsg(formatCloudError(err, t));
  } finally {
    setWriteOpBusy(false);
  }
}

function useCloudActionOverlays({
  showNewFolderModal,
  renameTarget,
  menuEntry,
  setRenameTarget,
  setShowNewFolderModal,
  setMenuEntry,
  newFolderInputRef,
  renameInputRef,
}: {
  showNewFolderModal: boolean;
  renameTarget: CloudFileEntry | null;
  menuEntry: CloudFileEntry | null;
  setRenameTarget: (target: null) => void;
  setShowNewFolderModal: (open: boolean) => void;
  setMenuEntry: (entry: null) => void;
  newFolderInputRef: { current: HTMLInputElement | null };
  renameInputRef: { current: HTMLInputElement | null };
}) {
  useOverlayBackHandler(Boolean(showNewFolderModal || renameTarget || menuEntry), () => {
    if (renameTarget) {
      setRenameTarget(null);
    } else if (showNewFolderModal) {
      setShowNewFolderModal(false);
    } else if (menuEntry) {
      setMenuEntry(null);
    }
  });

  useEffect(() => {
    if (!menuEntry) return;
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMenuEntry(null);
    };
    window.addEventListener('keydown', handleKey, true);
    return () => window.removeEventListener('keydown', handleKey, true);
  }, [menuEntry, setMenuEntry]);

  useEffect(() => {
    if (showNewFolderModal) {
      window.setTimeout(() => newFolderInputRef.current?.focus(), 0);
    }
  }, [showNewFolderModal, newFolderInputRef]);

  useEffect(() => {
    if (!renameTarget) return;
    const input = renameInputRef.current;
    if (!input) return;
    window.setTimeout(() => {
      input.focus();
      const val = input.value;
      if (renameTarget.isFolder) {
        input.setSelectionRange(0, val.length);
      } else {
        const lower = val.toLowerCase();
        const stemEnd = lower.endsWith('.fb2.zip')
          ? Math.max(0, val.length - 8)
          : val.lastIndexOf('.') > 0
            ? val.lastIndexOf('.')
            : val.length;
        input.setSelectionRange(0, stemEnd);
      }
    }, 0);
  }, [renameTarget, renameInputRef]);
}
