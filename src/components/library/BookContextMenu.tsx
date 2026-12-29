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

export function BookContextMenu({ title, author, onClose, ...actions }: BookContextMenuProps) {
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

        <BookContextActions {...actions} onClose={onClose} />
      </div>
    </div>
  );
}

function BookContextActions({
  isCached,
  isPinned,
  onTogglePin,
  onDownloadCache,
  onBookProperties,
  onRemoveFromCache,
  onRemoveFromHistory,
  onClose,
}: Omit<BookContextMenuProps, 'title' | 'author'>) {
  const { t } = useI18n();
  const closeThen = (action: () => void) => () => {
    onClose();
    action();
  };
  return (
    <div class="book-context-actions">
      <button
        type="button"
        class="nav-btn drawer-action-btn"
        data-testid="ctx-book-properties"
        onClick={closeThen(onBookProperties)}
      >
        {t('library.bookProperties')}
      </button>

      {isCached && (
        <button
          type="button"
          class="nav-btn drawer-action-btn"
          data-testid="ctx-remove-cache"
          onClick={closeThen(onRemoveFromCache)}
        >
          {t('library.removeFromCache')}
        </button>
      )}

      <button
        type="button"
        class="nav-btn drawer-action-btn"
        data-testid="ctx-toggle-pin"
        onClick={closeThen(onTogglePin)}
      >
        {isPinned ? t('library.unpin') : t('library.pin')}
      </button>

      {onDownloadCache && (
        <button
          type="button"
          class="nav-btn drawer-action-btn"
          onClick={closeThen(onDownloadCache)}
        >
          {t('library.cacheOffline')}
        </button>
      )}

      {onRemoveFromHistory && (
        <button
          type="button"
          class="nav-btn drawer-action-btn book-context-danger"
          data-testid="ctx-remove-history"
          onClick={closeThen(onRemoveFromHistory)}
        >
          {t('library.removeFromHistory')}
        </button>
      )}
    </div>
  );
}
