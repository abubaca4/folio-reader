import {
  BackHistoryIcon,
  DropboxIcon,
  FilePlusIcon,
  FolderIcon,
  RefreshIcon,
  WebDavServerIcon,
} from '@/components/icons';
import { useI18n } from '@/i18n';
import { type BookSourceProvider } from '@/storage/providers';
import { MetadataCatalogScanControl } from '../MetadataCatalogScanControl';
import type { useCloudDirectory } from './useCloudDirectory';
import type { useCloudBrowserSearch } from './useCloudBrowserSearch';
import type { useCloudBrowserCatalog } from './useCloudBrowserCatalog';
import type { useCloudUpload } from './useCloudUpload';
import type { useCloudFileActions } from './useCloudFileActions';

export function CloudBrowserHeader({
  sourceProvider,
  directory,
  search,
  catalog,
  upload,
  actions,
  handleHeaderBackClick,
}: {
  sourceProvider: BookSourceProvider;
  directory: ReturnType<typeof useCloudDirectory>;
  search: ReturnType<typeof useCloudBrowserSearch>;
  catalog: ReturnType<typeof useCloudBrowserCatalog>;
  upload: ReturnType<typeof useCloudUpload>;
  actions: ReturnType<typeof useCloudFileActions>;
  handleHeaderBackClick: () => void;
}) {
  const { t } = useI18n();
  const canWrite = Boolean(sourceProvider.canWrite);
  const { loading, isUpdating } = directory;
  const { handleRefreshFolderClick, subfolderSearchProgress } = search;
  const { metadataCatalogEnabled, setCatalogStatusMsg } = catalog;
  const { uploadProgress, uploadFileInputRef } = upload;
  const { writeOpBusy, openNewFolderDialog } = actions;
  return (
    <div class="cloud-browser-header">
      <CloudBrowserTitle
        sourceProvider={sourceProvider}
        directory={directory}
        onBack={handleHeaderBackClick}
      />
      <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
        {canWrite && (
          <>
            <button
              type="button"
              class="nav-btn"
              data-testid="cloud-upload-btn"
              disabled={Boolean(uploadProgress) || writeOpBusy}
              onClick={() => uploadFileInputRef.current?.click()}
            >
              <FilePlusIcon className="ui-icon" /> <span>{t('library.uploadFiles')}</span>
            </button>
            <button
              type="button"
              class="nav-btn"
              data-testid="cloud-new-folder-btn"
              disabled={writeOpBusy}
              onClick={openNewFolderDialog}
            >
              <FolderIcon className="ui-icon" /> <span>{t('library.newFolder')}</span>
            </button>
          </>
        )}
        {metadataCatalogEnabled && (
          <MetadataCatalogScanControl
            compact
            sourceId={sourceProvider.sourceId}
            sourceProvider={sourceProvider}
            onStatusMessage={setCatalogStatusMsg}
          />
        )}
        <button
          type="button"
          class="nav-btn"
          data-testid="cloud-refresh-btn"
          title={t('library.refreshFolderTooltip')}
          aria-label={t('library.refreshFolderTooltip')}
          disabled={loading || isUpdating}
          onClick={handleRefreshFolderClick}
        >
          <RefreshIcon
            className={`ui-icon ${isUpdating || subfolderSearchProgress ? 'icon-spin' : ''}`}
          />{' '}
          <span>{t('library.refreshFolder')}</span>
        </button>
      </div>
    </div>
  );
}

function CloudBrowserTitle({
  sourceProvider,
  directory,
  onBack,
}: {
  sourceProvider: BookSourceProvider;
  directory: ReturnType<typeof useCloudDirectory>;
  onBack: () => void;
}) {
  const { t } = useI18n();
  const { currentPath, isUpdating } = directory;
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: '8px', minWidth: 0 }}>
      <button
        type="button"
        class="nav-btn"
        data-testid="cloud-back-btn"
        title={currentPath !== '' ? t('library.upToParentFolder') : t('library.backToRecentBooks')}
        aria-label={
          currentPath !== '' ? t('library.upToParentFolder') : t('library.backToRecentBooks')
        }
        onClick={onBack}
      >
        <BackHistoryIcon className="ui-icon" />
      </button>
      <div style={{ minWidth: 0 }}>
        <h1
          style={{
            margin: 0,
            fontSize: '1.15rem',
            display: 'flex',
            alignItems: 'center',
            gap: '6px',
            flexWrap: 'wrap',
          }}
        >
          {sourceProvider.providerType === 'dropbox' ? (
            <DropboxIcon className="ui-icon" />
          ) : sourceProvider.providerType === 'webdav' ? (
            <WebDavServerIcon className="ui-icon" />
          ) : null}
          <span>{sourceProvider.displayName}</span>
          {isUpdating && (
            <span
              class="muted cloud-updating-badge"
              role="status"
              data-testid="cloud-updating-indicator"
            >
              {t('library.updatingFolder')}
            </span>
          )}
        </h1>
      </div>
    </div>
  );
}
