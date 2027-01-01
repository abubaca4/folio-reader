import type { BookMetadata } from '@/types/book';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { PinIcon } from '@/components/icons';
import { useI18n } from '@/i18n';
import { type BookSourceProvider, type CloudFileEntry } from '@/storage/providers';
import { formatBytes } from '@/utils/formatBytes';
import { CloudFolderDownloadDialog } from '../CloudFolderDownloadDialog';
import type { useCloudUpload } from './useCloudUpload';
import type { useCloudFileActions } from './useCloudFileActions';

type DialogOptions = {
  sourceProvider: BookSourceProvider;
  onLibraryRefresh?: () => void;
  onCacheOrPinCloudBook: (entry: CloudFileEntry, cachedMeta?: BookMetadata) => void;
  actions: ReturnType<typeof useCloudFileActions>;
  upload: ReturnType<typeof useCloudUpload>;
  cachedByRelativePath: Map<string, BookMetadata>;
};
export function CloudBrowserDialogs(options: DialogOptions) {
  const { actions, upload, sourceProvider, onLibraryRefresh } = options;
  const { downloadFolder, setDownloadFolder } = actions;
  return (
    <>
      <CloudEntryMenu {...options} />
      <CloudNewFolderDialog actions={actions} />
      <CloudRenameDialog actions={actions} />
      {downloadFolder && (
        <CloudFolderDownloadDialog
          folder={downloadFolder}
          provider={sourceProvider}
          onClose={() => setDownloadFolder(null)}
          onRefresh={onLibraryRefresh}
        />
      )}
      <CloudWriteConfirmations actions={actions} upload={upload} />
    </>
  );
}
function CloudEntryMenu({
  actions,
  sourceProvider,
  cachedByRelativePath,
  onCacheOrPinCloudBook,
}: DialogOptions) {
  const { t } = useI18n();
  const canWrite = Boolean(sourceProvider.canWrite);
  const { menuEntry, setMenuEntry, openRenameDialogFor, setDeleteTarget } = actions;
  const menuCachedBook =
    menuEntry && !menuEntry.isFolder
      ? cachedByRelativePath.get(menuEntry.relativePath.toLowerCase())
      : undefined;

  return (
    <>
      {menuEntry && (
        <div
          class="modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-labelledby="cloud-actions-title"
          data-testid={`cloud-entry-menu-${menuEntry.name}`}
          onClick={(e) => {
            if (e.target === e.currentTarget) setMenuEntry(null);
          }}
        >
          <div class="modal-dialog card book-context-dialog">
            <div class="modal-header-row">
              <strong class="book-context-title" id="cloud-actions-title">
                {menuEntry.name}
              </strong>
              <button
                type="button"
                class="nav-btn"
                aria-label={t('common.close')}
                onClick={() => setMenuEntry(null)}
              >
                ×
              </button>
            </div>
            <div class="book-context-actions">
              {menuCachedBook && (
                <button
                  type="button"
                  class="nav-btn drawer-action-btn"
                  onClick={() => {
                    onCacheOrPinCloudBook(menuEntry, menuCachedBook);
                    setMenuEntry(null);
                  }}
                >
                  <PinIcon pinned={menuCachedBook.isPinned} className="ui-icon" />
                  {menuCachedBook.isPinned ? t('library.unpin') : t('library.pin')}
                </button>
              )}
              {canWrite && (
                <>
                  <button
                    type="button"
                    class="nav-btn drawer-action-btn"
                    data-testid={`cloud-menu-rename-${menuEntry.name}`}
                    onClick={() => openRenameDialogFor(menuEntry)}
                  >
                    {t('library.rename')}
                  </button>
                  <button
                    type="button"
                    class="nav-btn drawer-action-btn book-context-danger"
                    data-testid={`cloud-menu-delete-${menuEntry.name}`}
                    onClick={() => {
                      setDeleteTarget(menuEntry);
                      setMenuEntry(null);
                    }}
                  >
                    {t('common.delete')}
                  </button>
                </>
              )}
            </div>
          </div>
        </div>
      )}
    </>
  );
}

function CloudNewFolderDialog({ actions }: Pick<DialogOptions, 'actions'>) {
  const { t } = useI18n();
  const {
    showNewFolderModal,
    setShowNewFolderModal,
    newFolderInputRef,
    newFolderDraft,
    setNewFolderDraft,
    newFolderError,
    setNewFolderError,
    writeOpBusy,
    handleConfirmNewFolder,
  } = actions;
  return (
    <>
      {showNewFolderModal && (
        <div
          class="modal-backdrop"
          role="dialog"
          aria-modal="true"
          data-testid="cloud-new-folder-modal"
          onClick={(e) => {
            if (e.target === e.currentTarget && !writeOpBusy) setShowNewFolderModal(false);
          }}
        >
          <div class="modal-dialog card confirm-modal-dialog">
            <div class="modal-header-row">
              <strong>{t('library.newFolder')}</strong>
              <button
                type="button"
                class="nav-btn"
                disabled={writeOpBusy}
                onClick={() => setShowNewFolderModal(false)}
              >
                ×
              </button>
            </div>
            <label class="settings-field" style={{ marginTop: '8px' }}>
              <span>{t('library.newFolderPrompt')}</span>
              <input
                ref={newFolderInputRef}
                type="text"
                class="text-input"
                data-testid="cloud-new-folder-input"
                value={newFolderDraft}
                onInput={(e) => {
                  setNewFolderDraft((e.currentTarget as HTMLInputElement).value);
                  setNewFolderError(null);
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    void handleConfirmNewFolder();
                  } else if (e.key === 'Escape' && !writeOpBusy) {
                    setShowNewFolderModal(false);
                  }
                }}
              />
            </label>
            {newFolderError && (
              <div
                class="error-banner"
                style={{ fontSize: '0.8rem', padding: '6px 8px', marginTop: '6px' }}
              >
                {newFolderError}
              </div>
            )}
            <div class="jump-actions">
              <button
                type="button"
                class="nav-btn"
                disabled={writeOpBusy}
                onClick={() => setShowNewFolderModal(false)}
              >
                {t('common.cancel')}
              </button>
              <button
                type="button"
                class="primary-btn"
                data-testid="cloud-new-folder-submit"
                disabled={writeOpBusy}
                onClick={() => void handleConfirmNewFolder()}
              >
                {t('common.confirm')}
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}

function CloudRenameDialog({ actions }: Pick<DialogOptions, 'actions'>) {
  const { t } = useI18n();
  const {
    renameTarget,
    setRenameTarget,
    renameInputRef,
    renameDraft,
    setRenameDraft,
    renameError,
    setRenameError,
    writeOpBusy,
    handleConfirmRename,
  } = actions;
  return (
    <>
      {renameTarget && (
        <div
          class="modal-backdrop"
          role="dialog"
          aria-modal="true"
          data-testid="cloud-rename-modal"
          onClick={(e) => {
            if (e.target === e.currentTarget && !writeOpBusy) setRenameTarget(null);
          }}
        >
          <div class="modal-dialog card confirm-modal-dialog">
            <div class="modal-header-row">
              <strong>{t('library.rename')}</strong>
              <button
                type="button"
                class="nav-btn"
                disabled={writeOpBusy}
                onClick={() => setRenameTarget(null)}
              >
                ×
              </button>
            </div>
            <label class="settings-field" style={{ marginTop: '8px' }}>
              <span>{t('library.renamePrompt')}</span>
              <input
                ref={renameInputRef}
                type="text"
                class="text-input"
                data-testid="cloud-rename-input"
                value={renameDraft}
                onInput={(e) => {
                  setRenameDraft((e.currentTarget as HTMLInputElement).value);
                  setRenameError(null);
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    void handleConfirmRename();
                  } else if (e.key === 'Escape' && !writeOpBusy) {
                    setRenameTarget(null);
                  }
                }}
              />
            </label>
            {renameError && (
              <div
                class="error-banner"
                style={{ fontSize: '0.8rem', padding: '6px 8px', marginTop: '6px' }}
              >
                {renameError}
              </div>
            )}
            <div class="jump-actions">
              <button
                type="button"
                class="nav-btn"
                disabled={writeOpBusy}
                onClick={() => setRenameTarget(null)}
              >
                {t('common.cancel')}
              </button>
              <button
                type="button"
                class="primary-btn"
                data-testid="cloud-rename-submit"
                disabled={writeOpBusy}
                onClick={() => void handleConfirmRename()}
              >
                {t('common.confirm')}
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}

function CloudWriteConfirmations({ actions, upload }: Pick<DialogOptions, 'actions' | 'upload'>) {
  const { t } = useI18n();
  const { uploadConfirmation, setUploadConfirmation, confirmUpload } = upload;
  const { deleteTarget, setDeleteTarget, handleConfirmDelete, writeOpBusy } = actions;
  return (
    <>
      {uploadConfirmation && (
        <ConfirmDialog
          title={t('library.replaceCloudFiles')}
          message={t('library.replaceCloudFilesBody')}
          details={
            <ul class="modal-scroll-body cloud-upload-conflicts">
              {uploadConfirmation.conflicts.map(({ name, previousSize, incomingSize }, index) => {
                let previous = previousSize === null ? '—' : formatBytes(previousSize);
                let incoming = formatBytes(incomingSize);
                if (
                  previousSize !== null &&
                  previousSize !== incomingSize &&
                  previous === incoming
                ) {
                  previous = t('common.bytes', { value: previousSize });
                  incoming = t('common.bytes', { value: incomingSize });
                }
                return (
                  <li key={index}>
                    {t('library.replaceCloudFileSizes', { name, previous, incoming })}
                  </li>
                );
              })}
            </ul>
          }
          confirmLabel={t('library.replaceCloudFiles')}
          cancelLabel={t('common.cancel')}
          confirmDanger
          onCancel={() => setUploadConfirmation(null)}
          onConfirm={confirmUpload}
        />
      )}

      {deleteTarget && (
        <ConfirmDialog
          title={t('library.deleteItemTitle', { name: deleteTarget.name })}
          message={t(
            deleteTarget.isFolder ? 'library.deleteFolderConfirm' : 'library.deleteFileConfirm',
            { name: deleteTarget.name }
          )}
          confirmLabel={t('common.delete')}
          cancelLabel={t('common.cancel')}
          confirmDanger
          onConfirm={() => void handleConfirmDelete()}
          onCancel={() => {
            if (!writeOpBusy) setDeleteTarget(null);
          }}
        />
      )}
    </>
  );
}
