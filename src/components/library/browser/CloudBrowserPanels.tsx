import { bookAccept } from '@/parsers/core/formats';
import { useI18n } from '@/i18n';
import type { ComponentChildren } from 'preact';
import type { useCloudDirectory } from './useCloudDirectory';
import type { useCloudBrowserSearch } from './useCloudBrowserSearch';
import type { useCloudBrowserCatalog } from './useCloudBrowserCatalog';
import type { useCloudUpload } from './useCloudUpload';

export function CloudBrowserDropzone({
  canWrite,
  upload,
  children,
}: {
  canWrite: boolean;
  upload: ReturnType<typeof useCloudUpload>;
  children: ComponentChildren;
}) {
  const { setIsCloudDragging, cloudDropDepthRef, requestUploadFiles, uploadFileInputRef } = upload;
  return (
    <section
      class="card cloud-browser-section"
      data-testid="cloud-browser-view"
      data-cloud-writable-dropzone={canWrite ? 'true' : undefined}
      onDragEnter={
        canWrite
          ? (e) => {
              if (!e.dataTransfer?.types || !Array.from(e.dataTransfer.types).includes('Files')) {
                return;
              }
              e.preventDefault();
              e.stopPropagation();
              cloudDropDepthRef.current += 1;
              setIsCloudDragging(true);
            }
          : undefined
      }
      onDragOver={
        canWrite
          ? (e) => {
              if (!e.dataTransfer?.types || !Array.from(e.dataTransfer.types).includes('Files')) {
                return;
              }
              e.preventDefault();
              e.stopPropagation();
              e.dataTransfer.dropEffect = 'copy';
            }
          : undefined
      }
      onDragLeave={
        canWrite
          ? (e) => {
              e.stopPropagation();
              cloudDropDepthRef.current = Math.max(0, cloudDropDepthRef.current - 1);
              if (cloudDropDepthRef.current === 0) {
                setIsCloudDragging(false);
              }
            }
          : undefined
      }
      onDrop={
        canWrite
          ? (e) => {
              e.preventDefault();
              e.stopPropagation();
              cloudDropDepthRef.current = 0;
              setIsCloudDragging(false);
              if (e.dataTransfer?.files?.length) {
                void requestUploadFiles(e.dataTransfer.files);
              }
            }
          : undefined
      }
    >
      {canWrite && (
        <input
          ref={uploadFileInputRef}
          type="file"
          multiple
          accept={bookAccept}
          class="sr-only"
          data-testid="cloud-upload-file-input"
          onChange={(e) => {
            const input = e.currentTarget as HTMLInputElement;
            if (input.files?.length) {
              void requestUploadFiles(input.files);
            }
            input.value = '';
          }}
        />
      )}
      {children}
    </section>
  );
}

export function CloudUploadStatuses({
  canWrite,
  catalog,
  upload,
  lookupHint,
}: {
  canWrite: boolean;
  catalog: ReturnType<typeof useCloudBrowserCatalog>;
  upload: ReturnType<typeof useCloudUpload>;
  lookupHint?: string | null;
}) {
  const { t } = useI18n();
  const { uploadProgress, uploadAbortRef, isCloudDragging } = upload;
  const { catalogStatusMsg, setCatalogStatusMsg } = catalog;
  return (
    <>
      {uploadProgress && (
        <div class="cloud-search-progress-banner" role="status" data-testid="cloud-upload-progress">
          <span>
            {t('library.uploadingFileProgress', {
              index: uploadProgress.index,
              total: uploadProgress.total,
              name: uploadProgress.fileName,
              percent: uploadProgress.percent,
            })}
          </span>
          <button
            type="button"
            class="nav-btn"
            data-testid="cloud-upload-cancel-btn"
            onClick={() => uploadAbortRef.current?.abort()}
          >
            {t('common.cancel')}
          </button>
        </div>
      )}

      {isCloudDragging && canWrite && (
        <div class="cloud-drop-inline-banner" data-testid="cloud-drop-overlay">
          <strong>{t('library.cloudDropOverlayHint')}</strong>
        </div>
      )}

      {catalogStatusMsg && (
        <div class="status-banner" role="status" data-testid="cloud-catalog-status">
          <span>{catalogStatusMsg}</span>
          <button type="button" class="nav-btn" onClick={() => setCatalogStatusMsg(null)}>
            {t('common.close')}
          </button>
        </div>
      )}

      {lookupHint && (
        <div class="status-banner" role="status" data-testid="cloud-lookup-hint">
          {t('library.cloudLookingFor', { target: lookupHint })}
        </div>
      )}
    </>
  );
}

export function CloudSearchStatuses({
  directory,
  search,
}: {
  directory: ReturnType<typeof useCloudDirectory>;
  search: ReturnType<typeof useCloudBrowserSearch>;
}) {
  const { t } = useI18n();
  const { isSearchingRemote, subfolderSearchProgress, handleStopSubfolderSearch } = search;
  const { errorMsg } = directory;
  return (
    <>
      {isSearchingRemote && (
        <div class="status-banner" role="status" data-testid="cloud-search-status">
          {t('library.searchingCloud')}
        </div>
      )}

      {subfolderSearchProgress && (
        <div class="cloud-search-progress-banner" role="status" data-testid="cloud-search-progress">
          <span>
            {t('library.searchingSubfolders', {
              done: subfolderSearchProgress.done,
              total: subfolderSearchProgress.total,
            })}
          </span>
          <button
            type="button"
            class="nav-btn"
            data-testid="cloud-search-stop-btn"
            onClick={handleStopSubfolderSearch}
          >
            {t('library.stopSearch')}
          </button>
        </div>
      )}

      {errorMsg && (
        <div class="error-banner" role="alert" data-testid="cloud-browser-error">
          {errorMsg}
        </div>
      )}
    </>
  );
}

export function CloudBrowserBreadcrumbs({
  directory,
  search,
}: {
  directory: ReturnType<typeof useCloudDirectory>;
  search: ReturnType<typeof useCloudBrowserSearch>;
}) {
  const { t } = useI18n();
  const { currentPath, loadDirectory } = directory;
  const { setSearchQuery } = search;
  const breadcrumbs = currentPath ? currentPath.split('/').filter(Boolean) : [];

  return (
    <nav class="cloud-breadcrumbs" aria-label="Folder breadcrumbs">
      <button
        type="button"
        class={`cloud-crumb-btn ${currentPath === '' ? 'cloud-crumb-active' : ''}`}
        onClick={() => {
          setSearchQuery('');
          void loadDirectory('', { historyMode: 'push' });
        }}
      >
        {t('library.catalogRoot')}
      </button>
      {breadcrumbs.map((seg, idx) => {
        const targetPath = breadcrumbs.slice(0, idx + 1).join('/');
        const isCurrent = idx === breadcrumbs.length - 1;
        return (
          <span key={targetPath} class="cloud-crumb-item">
            <span class="muted">/</span>
            <button
              type="button"
              class={`cloud-crumb-btn ${isCurrent ? 'cloud-crumb-active' : ''}`}
              onClick={() => {
                setSearchQuery('');
                void loadDirectory(targetPath, { historyMode: 'push' });
              }}
            >
              {seg}
            </button>
          </span>
        );
      })}
    </nav>
  );
}
