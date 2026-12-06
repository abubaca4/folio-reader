import { useEffect, useState } from 'preact/hooks';
import {
  CloudIcon,
  DropboxIcon,
  FilePlusIcon,
  FolderIcon,
  RefreshIcon,
  SettingsIcon,
  WebDavServerIcon,
} from '@/components/icons';
import { useI18n } from '@/i18n';
import { useOverlayBackHandler } from '@/router/overlayHistory';
import { useCloudConnections } from '@/storage';
import { getCloudSyncEngine } from '@/sync';
import type { ZipCodepage } from '@/types/book';
import { formatBytes } from '@/utils/formatBytes';

export interface DevTestBookItem {
  name: string;
  size: number;
  mtime: number;
}

export interface LibrarySideDrawerProps {
  open: boolean;
  zipCodepage: ZipCodepage;
  devBooks: DevTestBookItem[];
  busy: boolean;
  syncing?: boolean;
  onChangeZipCodepage: (cp: ZipCodepage) => void;
  onTriggerLocalFilePicker: () => void;
  onOpenCloudSource: (sourceId: string) => void;
  onOpenCloudConnections: () => void;
  onImportDevBook: (entry: DevTestBookItem) => void;
  onSyncNow: () => void;
  onClose: () => void;
}

export function LibrarySideDrawer({
  open,
  zipCodepage,
  devBooks,
  busy,
  syncing = false,
  onChangeZipCodepage,
  onTriggerLocalFilePicker,
  onOpenCloudSource,
  onOpenCloudConnections,
  onImportDevBook,
  onSyncNow,
  onClose,
}: LibrarySideDrawerProps) {
  const { t } = useI18n();
  const [connState, connStore] = useCloudConnections();
  const [showSourcePicker, setShowSourcePicker] = useState(false);

  useOverlayBackHandler(open, onClose);

  useEffect(() => {
    if (!open) {
      setShowSourcePicker(false);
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

  if (!open) return null;

  const bookSources = connStore.getBookSourceProviders();
  const hasActiveSync = Boolean(connState.activeSyncSourceId);

  const handleOpenFromCloudClick = () => {
    if (bookSources.length === 0) {
      onClose();
      onOpenCloudConnections();
      return;
    }
    if (bookSources.length === 1) {
      onClose();
      onOpenCloudSource(bookSources[0]!.sourceId);
      return;
    }
    setShowSourcePicker((v) => !v);
  };

  return (
    <div
      class="drawer-backdrop"
      data-testid="library-drawer-backdrop"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <aside
        class="reader-drawer card"
        role="dialog"
        aria-modal="true"
        aria-label={t('reader.menu')}
        data-testid="library-side-drawer"
      >
        <div class="modal-header-row">
          <strong>{t('library.title')}</strong>
          <button type="button" class="nav-btn" aria-label={t('common.close')} onClick={onClose}>
            ×
          </button>
        </div>

        <div class="drawer-actions-col">
          <button
            type="button"
            class="nav-btn drawer-action-btn"
            data-testid="drawer-open-file"
            disabled={busy}
            onClick={() => {
              onClose();
              onTriggerLocalFilePicker();
            }}
          >
            <FilePlusIcon className="ui-icon" />
            <span>{t('library.openFromFile')}</span>
          </button>

          <button
            type="button"
            class="nav-btn drawer-action-btn"
            data-testid="drawer-open-cloud"
            disabled={busy}
            onClick={handleOpenFromCloudClick}
          >
            <CloudIcon className="ui-icon" />
            <span>{t('library.openFromCloud')}</span>
          </button>

          {showSourcePicker && bookSources.length > 1 && (
            <div class="drawer-nested-list" data-testid="drawer-cloud-source-picker">
              <div class="muted" style={{ fontSize: '0.78rem', marginBottom: '4px' }}>
                {t('library.chooseCloudSource')}
              </div>
              {bookSources.map((src) => (
                <button
                  key={src.sourceId}
                  type="button"
                  class="nav-btn drawer-action-btn"
                  data-testid={`pick-cloud-source-${src.sourceId}`}
                  onClick={() => {
                    onClose();
                    onOpenCloudSource(src.sourceId);
                  }}
                >
                  {src.providerType === 'dropbox' ? (
                    <DropboxIcon className="ui-icon" />
                  ) : src.providerType === 'webdav' ? (
                    <WebDavServerIcon className="ui-icon" />
                  ) : (
                    <FolderIcon className="ui-icon" />
                  )}
                  <span>{src.displayName}</span>
                </button>
              ))}
            </div>
          )}

          <button
            type="button"
            class="nav-btn drawer-action-btn"
            data-testid="drawer-open-connections"
            onClick={() => {
              onClose();
              onOpenCloudConnections();
            }}
          >
            <SettingsIcon className="ui-icon" />
            <span>
              {t('library.cloudConnections')}
              {connState.connections.length > 0 ? ` (${connState.connections.length})` : ''}
            </span>
          </button>

          {hasActiveSync && getCloudSyncEngine() && (
            <button
              type="button"
              class="nav-btn drawer-action-btn"
              data-testid="drawer-sync-now"
              disabled={syncing}
              aria-busy={syncing ? 'true' : undefined}
              onClick={() => {
                if (!syncing) onSyncNow();
              }}
            >
              <RefreshIcon className={`ui-icon ${syncing ? 'icon-spin' : ''}`} />
              <span>{syncing ? t('library.syncingDrawerBtn') : t('library.syncNow')}</span>
            </button>
          )}
        </div>

        <hr class="drawer-divider" />

        <div class="drawer-control-row">
          <label for="drawer-zip-codepage" class="drawer-control-label">
            <span>{t('library.codepageLabel')}</span>
          </label>
          <select
            id="drawer-zip-codepage"
            class="select-control"
            data-testid="drawer-zip-codepage"
            value={zipCodepage}
            onChange={(e) => onChangeZipCodepage((e.target as HTMLSelectElement).value as ZipCodepage)}
          >
            <option value="auto">{t('library.codepageAuto')}</option>
            <option value="utf-8">{t('library.codepageUtf8')}</option>
            <option value="cp866">{t('library.codepageCp866')}</option>
            <option value="windows-1251">{t('library.codepageWin1251')}</option>
          </select>
        </div>

        {devBooks.length > 0 && (
          <>
            <hr class="drawer-divider" />
            <div data-testid="dev-test-books">
              <strong style={{ fontSize: '0.86rem', display: 'block', marginBottom: '6px' }}>
                {t('library.devTestBooks')}
              </strong>
              <div class="drawer-actions-col">
                {devBooks.map((entry) => (
                  <button
                    key={entry.name}
                    type="button"
                    class="nav-btn drawer-action-btn"
                    disabled={busy}
                    data-testid={`dev-import-${entry.name}`}
                    onClick={() => {
                      onClose();
                      onImportDevBook(entry);
                    }}
                  >
                    <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>
                      {entry.name} ({formatBytes(entry.size)})
                    </span>
                  </button>
                ))}
              </div>
            </div>
          </>
        )}
      </aside>
    </div>
  );
}
