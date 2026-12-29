import { useI18n } from '@/i18n';
import { type CloudFileEntry } from '@/storage/providers';
import { formatBytes } from '@/utils/formatBytes';
import type { useCloudDisplayPreferences } from './cloudDisplayPreferences';
import type { useVisibleCloudEntries } from './useVisibleCloudEntries';
import type { useCloudDirectory } from './useCloudDirectory';
import type { useCloudEntryMetadata } from './useCloudEntryMetadata';
import {
  CloudEntryProgress,
  formatCatalogMetaLine,
  renderEntryIcon,
  type useCloudEntryRenderers,
} from './cloudEntryRenderers';

interface EntriesProps extends EntryRenderProps {
  directory: ReturnType<typeof useCloudDirectory>;
  list: ReturnType<typeof useVisibleCloudEntries>;
  prefs: ReturnType<typeof useCloudDisplayPreferences>;
}

interface EntryRenderProps {
  handleEntryClick: (entry: CloudFileEntry) => void;
  metadata: ReturnType<typeof useCloudEntryMetadata>;
  renderEntryActions: ReturnType<typeof useCloudEntryRenderers>['renderEntryActions'];
}

type EntryProps = EntryRenderProps & {
  entry: CloudFileEntry;
  t: ReturnType<typeof useI18n>['t'];
  isSearchActive: boolean;
};

export function CloudBrowserEntries({ directory, list, prefs, ...render }: EntriesProps) {
  const { t } = useI18n();
  const { loading, entries } = directory;
  const { isSearchActive, displayedEntries, visibleEntries, hasMoreEntries, loadMoreSentinelRef } =
    list;
  const { viewMode } = prefs;
  return (
    <>
      {loading && entries === null && !isSearchActive ? (
        <p class="muted" data-testid="cloud-loading">
          {t('common.loading')}
        </p>
      ) : displayedEntries.length === 0 ? (
        <p class="muted" data-testid="cloud-empty">
          {isSearchActive ? t('library.searchEmpty') : t('library.catalogEmpty')}
        </p>
      ) : viewMode === 'details' ? (
        <CloudEntriesTable prefs={prefs} list={list} {...render} />
      ) : (
        <CloudEntriesGrid viewMode={viewMode} list={list} {...render} />
      )}
      {hasMoreEntries && (
        <div
          ref={loadMoreSentinelRef}
          class="cloud-load-more-sentinel muted"
          data-testid="cloud-load-more-sentinel"
        >
          {t('common.loading')} ({visibleEntries.length} / {displayedEntries.length})
        </div>
      )}
    </>
  );
}

function CloudEntriesTable({
  prefs,
  list,
  ...render
}: Pick<EntriesProps, 'prefs' | 'list'> & EntryRenderProps) {
  const { t } = useI18n();
  const { sortState, handleSortColumnClick } = prefs;
  const { visibleEntries, isSearchActive } = list;
  return (
    <div class="cloud-details-wrap" data-testid="cloud-entries-list" data-view-mode="details">
      <table class="cloud-details-table">
        <thead>
          <tr>
            <th>
              <button
                type="button"
                class="cloud-th-sort-btn"
                onClick={() => handleSortColumnClick('name')}
              >
                {t('library.sortByName')}
                {sortState.field === 'name' ? (sortState.dir === 'asc' ? ' ↑' : ' ↓') : ''}
              </button>
            </th>
            <th class="cloud-col-mtime">
              <button
                type="button"
                class="cloud-th-sort-btn"
                onClick={() => handleSortColumnClick('mtime')}
              >
                {t('library.sortByDate')}
                {sortState.field === 'mtime' ? (sortState.dir === 'asc' ? ' ↑' : ' ↓') : ''}
              </button>
            </th>
            <th class="cloud-col-size">
              <button
                type="button"
                class="cloud-th-sort-btn"
                onClick={() => handleSortColumnClick('size')}
              >
                {t('library.sortBySize')}
                {sortState.field === 'size' ? (sortState.dir === 'asc' ? ' ↑' : ' ↓') : ''}
              </button>
            </th>
            <th class="cloud-col-type">{t('library.colType')}</th>
            <th class="cloud-col-act" aria-label={t('library.bookActionsMenu')} />
          </tr>
        </thead>
        <tbody>
          {visibleEntries.map((entry) => (
            <CloudDetailsRow
              key={entry.relativePath}
              entry={entry}
              t={t}
              isSearchActive={isSearchActive}
              {...render}
            />
          ))}
        </tbody>
      </table>
    </div>
  );
}

function CloudDetailsRow({
  entry,
  t,
  isSearchActive,
  handleEntryClick,
  renderEntryActions,
  metadata,
}: EntryProps) {
  const { getEntryMetaInfo } = metadata;
  const { cachedMeta, hasRemoteUpdate, catMeta, thumbUrl, resumePct, pct, typeLabel, dateLabel } =
    getEntryMetaInfo(entry);
  return (
    <tr
      class="cloud-details-row"
      data-testid={entry.isFolder ? `cloud-folder-${entry.name}` : `cloud-file-${entry.name}`}
      onClick={() => handleEntryClick(entry)}
    >
      <td>
        <div class="cloud-details-name-cell">
          {renderEntryIcon(entry, 'sm', thumbUrl)}
          <div style={{ minWidth: 0 }}>
            <div class="cloud-entry-name-truncate">{entry.name}</div>
            {catMeta && (
              <div class="muted cloud-entry-submeta" data-testid={`cloud-meta-${entry.name}`}>
                {formatCatalogMetaLine(catMeta)}
              </div>
            )}
            {isSearchActive && entry.relativePath !== entry.name && (
              <div class="muted cloud-entry-subpath">{entry.relativePath}</div>
            )}
          </div>
          <CloudEntryProgress
            t={t}
            entry={entry}
            pct={pct}
            cachedMeta={cachedMeta}
            resumePct={resumePct}
            hasRemoteUpdate={hasRemoteUpdate}
          />
        </div>
      </td>
      <td class="muted cloud-col-mtime">{dateLabel || '—'}</td>
      <td class="muted cloud-col-size">{entry.isFolder ? '—' : formatBytes(entry.size)}</td>
      <td class="muted cloud-col-type">{typeLabel}</td>
      <td class="cloud-col-act" onClick={(e) => e.stopPropagation()}>
        {renderEntryActions(entry, cachedMeta)}
      </td>
    </tr>
  );
}

type CloudViewMode = ReturnType<typeof useCloudDisplayPreferences>['viewMode'];
const iconScales = {
  xlarge: 'xl',
  large: 'lg',
  medium: 'md',
  small: 'xs',
  list: 'sm',
  details: 'sm',
  tiles: 'sm',
} as const;

function CloudEntriesGrid({
  viewMode,
  list,
  ...render
}: Pick<EntriesProps, 'list'> & EntryRenderProps & { viewMode: CloudViewMode }) {
  const { t } = useI18n();
  const { visibleEntries, isSearchActive } = list;
  return (
    <ul
      class={`cloud-entries-grid cloud-entries-${viewMode}`}
      data-testid="cloud-entries-list"
      data-view-mode={viewMode}
    >
      {visibleEntries.map((entry) => (
        <CloudEntryCard
          key={entry.relativePath}
          entry={entry}
          t={t}
          isSearchActive={isSearchActive}
          viewMode={viewMode}
          {...render}
        />
      ))}
    </ul>
  );
}

function CloudEntryCard({
  entry,
  t,
  isSearchActive,
  viewMode,
  handleEntryClick,
  renderEntryActions,
  metadata,
}: EntryProps & { viewMode: CloudViewMode }) {
  const { getEntryMetaInfo } = metadata;

  const meta = getEntryMetaInfo(entry);
  const { cachedMeta, catMeta, thumbUrl } = meta;
  const iconScale = iconScales[viewMode];
  const isIconTileMode = iconScale !== 'sm';
  const iconWrapClass = isIconTileMode ? `cloud-icon-wrap-${viewMode}` : 'cloud-folder-icon-wrap';
  return (
    <li
      class={`cloud-entry-card ${isIconTileMode ? 'cloud-entry-icon-card ' : ''}cloud-entry-${viewMode}`}
      data-testid={entry.isFolder ? `cloud-folder-${entry.name}` : `cloud-file-${entry.name}`}
      onClick={() => handleEntryClick(entry)}
    >
      <div class={iconWrapClass}>{renderEntryIcon(entry, iconScale, thumbUrl)}</div>

      <div class="cloud-entry-body">
        <div class="cloud-entry-title">{entry.name}</div>
        {catMeta && (
          <div class="muted cloud-entry-submeta" data-testid={`cloud-meta-${entry.name}`}>
            {formatCatalogMetaLine(catMeta)}
          </div>
        )}
        {isSearchActive && entry.relativePath !== entry.name && (
          <div class="muted cloud-entry-subpath">{entry.relativePath}</div>
        )}
        <div
          class={`cloud-entry-meta muted ${viewMode === 'list' ? 'cloud-entry-list-meta-right' : ''}`}
        >
          <CloudCardMeta entry={entry} t={t} viewMode={viewMode} meta={meta} />
        </div>
      </div>

      <div class="cloud-entry-pin-slot" onClick={(e) => e.stopPropagation()}>
        {renderEntryActions(entry, cachedMeta)}
      </div>
    </li>
  );
}

function CloudCardMeta({
  entry,
  t,
  viewMode,
  meta,
}: {
  entry: CloudFileEntry;
  t: ReturnType<typeof useI18n>['t'];
  viewMode: CloudViewMode;
  meta: ReturnType<ReturnType<typeof useCloudEntryMetadata>['getEntryMetaInfo']>;
}) {
  const { typeLabel, dateLabel, pct, cachedMeta, resumePct, hasRemoteUpdate } = meta;
  return (
    <>
      {entry.isFolder ? (
        <>
          {viewMode !== 'small' && viewMode !== 'list' && <span>{typeLabel}</span>}
          {dateLabel && viewMode === 'tiles' && <span> • {dateLabel}</span>}
        </>
      ) : viewMode === 'list' ? (
        <>
          <span>{typeLabel}</span>
          <span>{formatBytes(entry.size)}</span>
          <CloudEntryProgress
            t={t}
            entry={entry}
            pct={pct}
            cachedMeta={cachedMeta}
            resumePct={resumePct}
            hasRemoteUpdate={hasRemoteUpdate}
          />
        </>
      ) : (
        <>
          <span>{formatBytes(entry.size)}</span>
          {viewMode === 'tiles' && <span> • {typeLabel}</span>}
          {viewMode === 'tiles' && dateLabel && <span> • {dateLabel}</span>}
          {pct !== null && (
            <>
              {' • '}
              <CloudEntryProgress
                t={t}
                entry={entry}
                pct={pct}
                cachedMeta={cachedMeta}
                resumePct={resumePct}
                hasRemoteUpdate={hasRemoteUpdate}
              />
            </>
          )}
          {pct === null && (cachedMeta || resumePct !== null) && (
            <>
              {' '}
              <CloudEntryProgress
                t={t}
                entry={entry}
                pct={null}
                cachedMeta={cachedMeta}
                resumePct={resumePct}
                hasRemoteUpdate={hasRemoteUpdate}
              />
            </>
          )}
        </>
      )}
    </>
  );
}
