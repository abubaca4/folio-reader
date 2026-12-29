import { SearchIcon } from '@/components/icons';
import { useI18n } from '@/i18n';
import type { useCloudBrowserSearch } from './useCloudBrowserSearch';
import type {
  CloudViewMode,
  CloudSortField,
  useCloudDisplayPreferences,
} from './cloudDisplayPreferences';

export function CloudBrowserToolbar({
  search,
  prefs,
  hasIndexedCatalog,
}: {
  search: ReturnType<typeof useCloudBrowserSearch>;
  prefs: ReturnType<typeof useCloudDisplayPreferences>;
  hasIndexedCatalog: boolean;
}) {
  return (
    <div class="cloud-explorer-toolbar">
      <CloudSearchInput search={search} hasIndexedCatalog={hasIndexedCatalog} />
      <CloudViewControls prefs={prefs} />
    </div>
  );
}

function CloudSearchInput({
  search,
  hasIndexedCatalog,
}: {
  search: ReturnType<typeof useCloudBrowserSearch>;
  hasIndexedCatalog: boolean;
}) {
  const { t } = useI18n();
  const {
    effectiveMetadataMode,
    searchQuery,
    setSearchQuery,
    clearSearch,
    searchByMetadata,
    setSearchByMetadata,
  } = search;
  return (
    <div class="cloud-search-row">
      <div class="cloud-search-box">
        <SearchIcon className="ui-icon cloud-search-icon" />
        <input
          type="search"
          class="text-input cloud-search-input"
          data-testid="cloud-search-input"
          placeholder={
            effectiveMetadataMode
              ? t('library.searchByMetadataPlaceholder')
              : t('library.searchCloudPlaceholder')
          }
          aria-label={
            effectiveMetadataMode
              ? t('library.searchByMetadataPlaceholder')
              : t('library.searchCloudPlaceholder')
          }
          value={searchQuery}
          onInput={(e) => setSearchQuery((e.currentTarget as HTMLInputElement).value)}
        />
        {searchQuery && (
          <button
            type="button"
            class="nav-btn icon-only-btn cloud-search-clear-btn"
            data-testid="cloud-search-clear-btn"
            aria-label={t('library.clearSearch')}
            title={t('library.clearSearch')}
            onClick={clearSearch}
          >
            ×
          </button>
        )}
      </div>
      {hasIndexedCatalog && (
        <label
          class="cloud-inline-control cloud-search-meta-toggle"
          style={{ cursor: 'pointer', whiteSpace: 'nowrap' }}
        >
          <input
            type="checkbox"
            data-testid="cloud-search-metadata-toggle"
            checked={searchByMetadata}
            onChange={(e) => setSearchByMetadata((e.currentTarget as HTMLInputElement).checked)}
          />
          <span>{t('library.searchByMetadataToggle')}</span>
        </label>
      )}
    </div>
  );
}

function CloudViewControls({ prefs }: { prefs: ReturnType<typeof useCloudDisplayPreferences> }) {
  const { t } = useI18n();
  const {
    viewMode,
    sortState,
    handleViewModeChange,
    handleSortFieldChange,
    toggleSortDirection,
    toggleFoldersFirst,
  } = prefs;
  return (
    <div class="cloud-toolbar-controls">
      <label class="cloud-inline-control">
        <span class="muted">{t('library.viewModeLabel')}</span>
        <select
          class="select-control"
          data-testid="cloud-view-mode-select"
          value={viewMode}
          onChange={(e) =>
            handleViewModeChange((e.target as HTMLSelectElement).value as CloudViewMode)
          }
        >
          <option value="xlarge">{t('library.viewXLargeIcons')}</option>
          <option value="large">{t('library.viewLargeIcons')}</option>
          <option value="medium">{t('library.viewMediumIcons')}</option>
          <option value="small">{t('library.viewSmallIcons')}</option>
          <option value="list">{t('library.viewList')}</option>
          <option value="details">{t('library.viewDetails')}</option>
          <option value="tiles">{t('library.viewTiles')}</option>
        </select>
      </label>

      <div class="cloud-inline-control">
        <label style={{ display: 'inline-flex', alignItems: 'center', gap: '4px' }}>
          <span class="muted">{t('library.sortLabel')}</span>
          <select
            class="select-control"
            data-testid="cloud-sort-field-select"
            value={sortState.field}
            onChange={(e) =>
              handleSortFieldChange((e.target as HTMLSelectElement).value as CloudSortField)
            }
          >
            <option value="name">{t('library.sortByName')}</option>
            <option value="mtime">{t('library.sortByDate')}</option>
            <option value="size">{t('library.sortBySize')}</option>
          </select>
        </label>
        <button
          type="button"
          class="nav-btn icon-only-btn"
          data-testid="cloud-sort-dir-btn"
          aria-label={t('library.sortDirectionToggle')}
          title={t('library.sortDirectionToggle')}
          onClick={toggleSortDirection}
        >
          {sortState.dir === 'asc' ? '↑' : '↓'}
        </button>
      </div>

      <label class="cloud-inline-control" style={{ cursor: 'pointer' }}>
        <input
          type="checkbox"
          data-testid="cloud-folders-first-checkbox"
          checked={sortState.foldersFirst}
          onChange={(e) => toggleFoldersFirst((e.currentTarget as HTMLInputElement).checked)}
        />
        <span>{t('library.sortFoldersFirst')}</span>
      </label>
    </div>
  );
}
