import type { BookMetadata } from '@/types/book';
import { DownloadIcon, FolderIcon, LocalFileIcon, MoreVerticalIcon } from '@/components/icons';
import { useI18n } from '@/i18n';
import { type CloudFileEntry } from '@/storage/providers';
import { type MetadataCatalogEntry } from '@/sync';
import type { useCloudFileActions } from './useCloudFileActions';

export function formatCatalogMetaLine(entry: MetadataCatalogEntry): string {
  const parts: string[] = [];
  if (entry.title) parts.push(entry.title);
  if (entry.authors.length > 0) parts.push(entry.authors.join(', '));
  if (entry.series) {
    parts.push(
      entry.seriesIndex !== undefined ? `${entry.series} #${entry.seriesIndex}` : entry.series
    );
  }
  return parts.join(' • ');
}

export function useCloudEntryRenderers({
  canWrite,
  busy,
  onCacheOrPinCloudBook,
  actions,
}: {
  canWrite: boolean;
  busy: boolean;
  onCacheOrPinCloudBook: (entry: CloudFileEntry, cachedMeta?: BookMetadata) => void;
  actions: ReturnType<typeof useCloudFileActions>;
}) {
  const { t } = useI18n();
  const { writeOpBusy, setDownloadFolder, menuEntry, setMenuEntry } = actions;
  const renderDownloadButton = (entry: CloudFileEntry) => (
    <button
      type="button"
      class="nav-btn icon-only-btn"
      data-testid={'cloud-cache-' + entry.name}
      title={t('library.cacheOffline')}
      aria-label={t('library.cacheOffline')}
      disabled={busy}
      onClick={(event) => {
        event.stopPropagation();
        onCacheOrPinCloudBook(entry);
      }}
    >
      <DownloadIcon className="ui-icon" />
    </button>
  );

  const renderEntryActions = (entry: CloudFileEntry, cachedMeta?: BookMetadata) => (
    <span class="cloud-entry-actions-wrap">
      {entry.isFolder ? (
        <button
          type="button"
          class="nav-btn icon-only-btn"
          data-testid={`cloud-download-folder-${entry.name}`}
          aria-label={t('library.folderDownload', { name: entry.name })}
          title={t('library.folderDownload', { name: entry.name })}
          disabled={busy || writeOpBusy}
          onClick={(event) => {
            event.stopPropagation();
            setDownloadFolder(entry);
          }}
        >
          <DownloadIcon className="ui-icon" />
        </button>
      ) : (
        !cachedMeta && renderDownloadButton(entry)
      )}
      {(canWrite || cachedMeta) && (
        <button
          type="button"
          class="nav-btn icon-only-btn"
          data-testid={`cloud-entry-menu-btn-${entry.name}`}
          aria-label={t('library.bookActionsMenu')}
          title={t('library.bookActionsMenu')}
          aria-haspopup="dialog"
          aria-expanded={menuEntry?.relativePath === entry.relativePath}
          disabled={busy || writeOpBusy}
          onClick={(e) => {
            e.stopPropagation();
            setMenuEntry(entry);
          }}
        >
          <MoreVerticalIcon className="ui-icon" />
        </button>
      )}
    </span>
  );

  return { renderEntryActions };
}

export const renderEntryIcon = (
  entry: CloudFileEntry,
  iconScale: 'xs' | 'sm' | 'md' | 'lg' | 'xl' = 'sm',
  thumbUrl?: string
) => {
  if (!entry.isFolder && thumbUrl) {
    return (
      <img
        src={thumbUrl}
        alt=""
        class={`cloud-entry-thumb cloud-entry-thumb-${iconScale}`}
        data-testid={`cloud-thumb-${entry.name}`}
        loading="lazy"
        decoding="async"
      />
    );
  }
  const cls =
    iconScale === 'xl'
      ? 'cloud-entry-icon-xl'
      : iconScale === 'lg'
        ? 'cloud-entry-icon-lg'
        : iconScale === 'md'
          ? 'cloud-entry-icon-md'
          : iconScale === 'xs'
            ? 'cloud-entry-icon-xs'
            : 'ui-icon';
  return entry.isFolder ? <FolderIcon className={cls} /> : <LocalFileIcon className={cls} />;
};

export function CloudEntryProgress({
  entry,
  t,
  pct,
  cachedMeta,
  resumePct,
  hasRemoteUpdate,
}: {
  entry: CloudFileEntry;
  t: ReturnType<typeof useI18n>['t'];
  pct: number | null;
  cachedMeta?: BookMetadata;
  resumePct: number | null;
  hasRemoteUpdate: boolean;
}) {
  return (
    <>
      {pct !== null && (
        <strong data-testid={`cloud-progress-${entry.name}`}>
          {t('library.percentComplete', { percent: pct })}
        </strong>
      )}
      {cachedMeta && (
        <span class={cachedMeta.isPinned ? 'badge-pinned' : 'badge-cached-green'}>
          {cachedMeta.isPinned ? t('library.pinned') : t('library.cached')}
        </span>
      )}
      {cachedMeta && hasRemoteUpdate && (
        <span class="badge-updated" data-testid={`cloud-updated-${entry.name}`}>
          {t('library.cloudUpdatedBadge')}
        </span>
      )}
      {!cachedMeta && resumePct !== null && (
        <span class="badge" data-testid={`cloud-resume-${entry.name}`}>
          {t('library.resumeBadge', { percent: resumePct })}
        </span>
      )}
    </>
  );
}
