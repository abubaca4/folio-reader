import { Fragment } from 'preact';
import {
  CloudIcon,
  DropboxIcon,
  LocalFileIcon,
  MoreVerticalIcon,
  WebDavServerIcon,
} from '@/components/icons';
import { BookCoverThumb } from '@/components/library/BookCoverThumb';
import { type UnifiedHistoryItem } from '@/components/library/recentHistory';
import { useI18n } from '@/i18n';
import { formatBytes, formatShortDate } from '@/utils/formatBytes';
import { isLocalOriginItem } from '../opening/librarySources';
import type { useRecentBatch } from './useRecentBatch';
import type { useRecentRowGestures } from './useRecentRowGestures';

function renderSourceIcon(providerType: string | undefined) {
  if (providerType === 'dropbox') {
    return <DropboxIcon className="cloud-source-icon" />;
  }
  if (providerType === 'webdav') {
    return <WebDavServerIcon className="cloud-source-icon" />;
  }
  if (providerType && providerType !== 'local') {
    return <CloudIcon className="cloud-source-icon" />;
  }
  return <LocalFileIcon className="cloud-source-icon" />;
}

function RecentBookSource({
  item,
  t,
}: {
  item: UnifiedHistoryItem;
  t: ReturnType<typeof useI18n>['t'];
}) {
  const isLocal = isLocalOriginItem(item);
  return (
    <span class="recent-book-source">
      {item.isCached && (
        <span
          class={item.isPinned ? 'badge-pinned' : 'badge-cached-green'}
          data-testid="book-status-cached"
        >
          {item.isPinned ? t('library.pinned') : t('library.cached')}
        </span>
      )}
      <span
        class={isLocal ? 'badge-local-source' : 'badge-cloud-source'}
        title={
          isLocal
            ? t('library.sourceLocalBadge')
            : item.providerType === 'dropbox'
              ? 'Dropbox'
              : t('library.sourceCloudBadge')
        }
        data-testid={
          item.isCached ? 'book-status-source' : isLocal ? 'book-status-local' : 'book-status-cloud'
        }
        data-source-type={item.providerType ?? (item.isCached || isLocal ? 'local' : 'cloud')}
      >
        {renderSourceIcon(item.providerType)}
      </span>
    </span>
  );
}

interface RecentBooksProps {
  batch: ReturnType<typeof useRecentBatch>;
  thumbRev: number;
  rowGestures: ReturnType<typeof useRecentRowGestures>;
  onOpen: (item: UnifiedHistoryItem) => void;
  onActions: (item: UnifiedHistoryItem) => void;
}

export function RecentBooks({ batch, thumbRev, rowGestures, onOpen, onActions }: RecentBooksProps) {
  const { t } = useI18n();
  const { visibleHistoryItems, pinnedHistoryCount, hasMoreHistoryItems, loadMoreSentinelRef } =
    batch;
  return (
    <section class="card" data-testid="recent-books-section">
      <div class="library-header-row">
        <h1 style={{ margin: 0, fontSize: '1.25rem' }}>{t('library.recentTitle')}</h1>
      </div>

      {visibleHistoryItems.length === 0 ? (
        <p class="muted" data-testid="library-empty-recent" style={{ marginBottom: 0 }}>
          {t('library.emptyRecent')}
        </p>
      ) : (
        <>
          <ul class="book-list" data-testid="cached-books-list">
            {visibleHistoryItems.map((item, index) => (
              <Fragment key={item.key}>
                {pinnedHistoryCount > 0 && (index === 0 || index === pinnedHistoryCount) && (
                  <li role="presentation">
                    <h2 class="recent-group-heading">
                      {index === 0 ? t('library.recentPinned') : t('library.recentOther')}
                    </h2>
                  </li>
                )}
                <RecentBookRow
                  item={item}
                  t={t}
                  thumbRev={thumbRev}
                  onActions={onActions}
                  gestures={rowGestures(item, onOpen, onActions)}
                />
              </Fragment>
            ))}
          </ul>
          {hasMoreHistoryItems && (
            <div
              ref={loadMoreSentinelRef}
              class="library-scroll-sentinel"
              data-testid="library-scroll-sentinel"
              aria-hidden="true"
            />
          )}
        </>
      )}
    </section>
  );
}

function RecentBookRow({
  item,
  t,
  thumbRev,
  onActions,
  gestures,
}: {
  item: UnifiedHistoryItem;
  t: ReturnType<typeof useI18n>['t'];
  thumbRev: number;
  onActions: RecentBooksProps['onActions'];
  gestures: ReturnType<RecentBooksProps['rowGestures']>;
}) {
  const dateText = formatShortDate(item.lastReadAt);
  return (
    <li
      class="book-row book-row-clickable recent-book-row"
      data-testid={item.localBook ? `book-row-${item.localBook.pathHash}` : `book-row-${item.key}`}
      {...gestures}
    >
      <BookCoverThumb
        book={item.localBook}
        bookId={item.bookId}
        format={item.format}
        thumbRev={thumbRev}
      />

      <div class="book-row-info">
        <button
          type="button"
          class="recent-book-open"
          title={item.title}
          onKeyDown={(e) => {
            if (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) {
              e.preventDefault();
              onActions(item);
            }
          }}
        >
          <span class="book-row-title">{item.title}</span>
        </button>
        <div class="book-row-meta recent-book-author">
          {item.author || t('reader.authorUnknown')}
        </div>
        <div class="book-row-meta book-row-status-meta">
          <strong>{t('library.percentComplete', { percent: item.percent })}</strong>
          {dateText && <span>{t('library.lastReadAt', { date: dateText })}</span>}
          {item.fileSize ? (
            <span class="recent-book-size">{formatBytes(item.fileSize)}</span>
          ) : null}
          <RecentBookSource item={item} t={t} />
        </div>
      </div>

      <div
        class="book-row-compact-actions"
        onClick={(e) => e.stopPropagation()}
        onTouchStart={(e) => e.stopPropagation()}
      >
        <button
          type="button"
          class="nav-btn icon-only-btn"
          data-testid={
            item.localBook ? `context-btn-${item.localBook.pathHash}` : `context-btn-${item.key}`
          }
          aria-label={t('library.bookActionsMenu')}
          aria-haspopup="dialog"
          title={t('library.bookActionsMenu')}
          onClick={() => onActions(item)}
        >
          <MoreVerticalIcon className="ui-icon" />
        </button>
      </div>
    </li>
  );
}
