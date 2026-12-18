import { useEffect } from 'preact/hooks';
import { useI18n } from '@/i18n';
import { useOverlayBackHandler } from '@/router/overlayHistory';

export interface BookContextMenuProps {
  title: string;
  author?: string;
  isCached: boolean;
  isPinned: boolean;
  onTogglePin: () => void;
  onDownloadCache?: () => void;
  onBookProperties: () => void;
  onRemoveFromCache: () => void;
  onRemoveFromHistory?: () => void;
  onClose: () => void;
}

export function BookContextMenu({
  title,
  author,
  isCached,
  isPinned,
  onTogglePin,
  onDownloadCache,
  onBookProperties,
  onRemoveFromCache,
  onRemoveFromHistory,
  onClose,
}: BookContextMenuProps) {
  const { t } = useI18n();

  useOverlayBackHandler(true, onClose);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [onClose]);

  return (
    <div
      class="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={t('library.bookActionsMenu')}
      data-testid="book-context-menu"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div class="modal-dialog card book-context-dialog">
        <div class="modal-header-row">
          <div style={{ minWidth: 0 }}>
            <div class="book-context-title">{title}</div>
            {author && <div class="muted book-context-author">{author}</div>}
          </div>
          <button type="button" class="nav-btn" aria-label={t('common.close')} onClick={onClose}>
            ×
          </button>
        </div>

        <div class="book-context-actions">
          <button
            type="button"
            class="nav-btn drawer-action-btn"
            data-testid="ctx-book-properties"
            onClick={() => {
              onClose();
              onBookProperties();
            }}
          >
            {t('library.bookProperties')}
          </button>

          {isCached && (
            <button
              type="button"
              class="nav-btn drawer-action-btn"
              data-testid="ctx-remove-cache"
              onClick={() => {
                onClose();
                onRemoveFromCache();
              }}
            >
              {t('library.removeFromCache')}
            </button>
          )}

          <button
            type="button"
            class="nav-btn drawer-action-btn"
            data-testid="ctx-toggle-pin"
            onClick={() => {
              onClose();
              onTogglePin();
            }}
          >
            {isPinned ? t('library.unpin') : t('library.pin')}
          </button>

          {onDownloadCache && (
            <button
              type="button"
              class="nav-btn drawer-action-btn"
              onClick={() => {
                onClose();
                onDownloadCache();
              }}
            >
              {t('library.cacheOffline')}
            </button>
          )}

          {onRemoveFromHistory && (
            <button
              type="button"
              class="nav-btn drawer-action-btn book-context-danger"
              data-testid="ctx-remove-history"
              onClick={() => {
                onClose();
                onRemoveFromHistory();
              }}
            >
              {t('library.removeFromHistory')}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
