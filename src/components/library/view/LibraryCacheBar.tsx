import { ConfirmDialog } from '@/components/ConfirmDialog';
import { MenuIcon } from '@/components/icons';
import { useI18n } from '@/i18n';
import { CacheManager, type StorageBreakdown } from '@/storage';
import { formatBytes } from '@/utils/formatBytes';
import type { useLibraryRoute } from './useLibraryRoute';

interface CacheBarProps {
  route: ReturnType<typeof useLibraryRoute>;
  storageBreakdown: StorageBreakdown | null;
  hasBottomMenuButton: boolean;
  onOpenDrawer: () => void;
  onClear: () => void;
}

export function LibraryCacheBar({
  route,
  storageBreakdown,
  hasBottomMenuButton,
  onOpenDrawer,
  onClear,
}: CacheBarProps) {
  const { t } = useI18n();
  const { activeCloudSourceId, cachedPath, navigateCachedLibrary } = route;
  return (
    <div class="slim-cache-bar card" data-testid="storage-quota">
      <div class="slim-cache-bar-info">
        {!hasBottomMenuButton && (
          <button
            type="button"
            class="nav-btn icon-only-btn"
            data-testid="library-menu-btn"
            aria-label={t('reader.menu')}
            title={t('reader.menu')}
            onClick={onOpenDrawer}
          >
            <MenuIcon className="ui-icon" />
          </button>
        )}
        <span class="slim-cache-label">
          <strong>{t('library.storageQuota')}:</strong>{' '}
          <span data-testid="book-cache-size">
            {storageBreakdown ? formatBytes(storageBreakdown.bookCacheBytes) : '—'}
          </span>
          <span class="muted slim-cache-avail">
            {' '}
            ({storageBreakdown ? formatBytes(storageBreakdown.availableBytes) : '—'})
          </span>
        </span>
      </div>
      <button
        type="button"
        class="nav-btn slim-cache-clear-btn"
        data-testid="clear-unpinned-cache-btn"
        disabled={!storageBreakdown}
        onClick={onClear}
      >
        {t('library.clearShort')}
      </button>
      {!activeCloudSourceId && (
        <div class="cached-view-switch" role="group" aria-label={t('library.cachedBookFolders')}>
          <button
            type="button"
            class="nav-btn"
            aria-pressed={cachedPath === null}
            onClick={() => navigateCachedLibrary(null)}
          >
            {t('library.recentView')}
          </button>
          <button
            type="button"
            class="nav-btn"
            aria-pressed={cachedPath !== null}
            data-testid="cached-view-toggle"
            onClick={() => navigateCachedLibrary('')}
          >
            {t('library.cachedBooksView')}
          </button>
        </div>
      )}
    </div>
  );
}

export function ClearUnpinnedDialog({
  storageBreakdown,
  onClose,
  refreshLibrary,
}: {
  storageBreakdown: StorageBreakdown;
  onClose: () => void;
  refreshLibrary: () => Promise<void>;
}) {
  const { t } = useI18n();
  return (
    <ConfirmDialog
      title={t('library.clearUnpinnedConfirmTitle')}
      message={
        storageBreakdown.unpinnedBookCount > 0
          ? t('library.clearUnpinnedConfirmBody', {
              count: storageBreakdown.unpinnedBookCount,
              size: formatBytes(storageBreakdown.unpinnedBookCacheBytes),
            })
          : t('library.clearUnpinnedNone')
      }
      confirmLabel={
        storageBreakdown.unpinnedBookCount > 0 ? t('common.confirm') : t('common.close')
      }
      cancelLabel={t('common.cancel')}
      confirmDanger={storageBreakdown.unpinnedBookCount > 0}
      onCancel={onClose}
      onConfirm={async () => {
        onClose();
        if (storageBreakdown.unpinnedBookCount > 0) {
          await new CacheManager().clearUnpinned();
          await refreshLibrary();
        }
      }}
    />
  );
}
