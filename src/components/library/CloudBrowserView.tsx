import { useCallback, useEffect, useMemo, useRef, useState } from 'preact/hooks';
import {
  BackHistoryIcon,
  DownloadIcon,
  DropboxIcon,
  FolderIcon,
  LocalFileIcon,
  PinIcon,
  RefreshIcon,
  SearchIcon,
  WebDavServerIcon,
} from '@/components/icons';
import { useI18n } from '@/i18n';
import {
  CloudStorageError,
  evictDirectoryCachePrefix,
  formatCloudError,
  getCachedDirectoryListing,
  isSupportedCloudBookFileName,
  listCachedDirectoriesForAccount,
  normalizeCachedDirectoryPath,
  putCachedDirectoryListing,
} from '@/storage';
import type { BookSourceProvider, CloudFileEntry } from '@/storage/providers';
import { matchRemoteEntryProgress, type ProgressIndexEntry } from '@/sync';
import type { BookMetadata } from '@/types/book';
import { formatBytes, formatShortDate } from '@/utils/formatBytes';

export type CloudViewMode = 'details' | 'list' | 'tiles' | 'icons';
export type CloudSortField = 'name' | 'mtime' | 'size';
export type CloudSortDirection = 'asc' | 'desc';

export interface CloudSortState {
  field: CloudSortField;
  dir: CloudSortDirection;
}

export interface CloudBrowserViewProps {
  sourceProvider: BookSourceProvider;
  cachedBooks: BookMetadata[];
  progressIndex: readonly ProgressIndexEntry[];
  busy: boolean;
  lookupHint?: string | null;
  onBack: () => void;
  onOpenCloudBook: (entry: CloudFileEntry) => void;
  onCacheOrPinCloudBook: (entry: CloudFileEntry, cachedMeta?: BookMetadata) => void;
}

const VIEW_MODE_STORAGE_KEY = 'folio-reader-cloud-view-mode-v1';
const SORT_PREF_STORAGE_KEY = 'folio-reader-cloud-sort-v1';
const SEARCH_DEBOUNCE_MS = 300;

let memoryViewMode: CloudViewMode = 'tiles';
let memorySortPref: CloudSortState = { field: 'name', dir: 'asc' };

export function readSavedCloudViewMode(): CloudViewMode {
  try {
    if (typeof window !== 'undefined' && typeof window.localStorage?.getItem === 'function') {
      const raw = window.localStorage.getItem(VIEW_MODE_STORAGE_KEY);
      if (raw === 'details' || raw === 'list' || raw === 'tiles' || raw === 'icons') {
        memoryViewMode = raw;
        return raw;
      }
    }
  } catch {
    // Ignore storage access errors.
  }
  return memoryViewMode;
}

export function saveCloudViewMode(mode: CloudViewMode): void {
  memoryViewMode = mode;
  try {
    if (typeof window !== 'undefined' && typeof window.localStorage?.setItem === 'function') {
      window.localStorage.setItem(VIEW_MODE_STORAGE_KEY, mode);
    }
  } catch {
    // Ignore storage write errors.
  }
}

export function readSavedCloudSort(): CloudSortState {
  try {
    if (typeof window !== 'undefined' && typeof window.localStorage?.getItem === 'function') {
      const raw = window.localStorage.getItem(SORT_PREF_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as Partial<CloudSortState>;
        const field: CloudSortField =
          parsed.field === 'mtime' || parsed.field === 'size' ? parsed.field : 'name';
        const dir: CloudSortDirection = parsed.dir === 'desc' ? 'desc' : 'asc';
        memorySortPref = { field, dir };
        return memorySortPref;
      }
    }
  } catch {
    // Ignore storage access errors.
  }
  return { ...memorySortPref };
}

export function saveCloudSort(sort: CloudSortState): void {
  memorySortPref = { ...sort };
  try {
    if (typeof window !== 'undefined' && typeof window.localStorage?.setItem === 'function') {
      window.localStorage.setItem(SORT_PREF_STORAGE_KEY, JSON.stringify(memorySortPref));
    }
  } catch {
    // Ignore storage write errors.
  }
}

function filterSupportedEntries(items: readonly CloudFileEntry[]): CloudFileEntry[] {
  return items.filter((item) => item.isFolder || isSupportedCloudBookFileName(item.name));
}

export function sortCloudEntries(
  items: readonly CloudFileEntry[],
  field: CloudSortField,
  dir: CloudSortDirection
): CloudFileEntry[] {
  const mult = dir === 'asc' ? 1 : -1;
  return [...items].sort((a, b) => {
    if (a.isFolder !== b.isFolder) {
      return a.isFolder ? -1 : 1;
    }
    if (field === 'mtime') {
      const diff = (a.mtime || 0) - (b.mtime || 0);
      if (diff !== 0) return diff * mult;
    } else if (field === 'size') {
      const diff = (a.size || 0) - (b.size || 0);
      if (diff !== 0) return diff * mult;
    } else {
      const cmp = a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });
      if (cmp !== 0) return cmp * mult;
    }
    return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });
  });
}

function isNotFoundCloudError(err: unknown): boolean {
  if (err instanceof CloudStorageError && err.code === 'NOT_FOUND') return true;
  if (err && typeof err === 'object' && 'status' in err) {
    return (err as { status?: number }).status === 404;
  }
  return false;
}

function getFileExtensionLabel(name: string): string {
  const lower = name.trim().toLowerCase();
  if (lower.endsWith('.fb2.zip')) return 'FB2.ZIP';
  const dotIdx = lower.lastIndexOf('.');
  if (dotIdx > 0 && dotIdx < lower.length - 1) {
    return lower.slice(dotIdx + 1).toUpperCase();
  }
  return 'FILE';
}

export function CloudBrowserView({
  sourceProvider,
  cachedBooks,
  progressIndex,
  busy,
  lookupHint,
  onBack,
  onOpenCloudBook,
  onCacheOrPinCloudBook,
}: CloudBrowserViewProps) {
  const { t } = useI18n();
  const [currentPath, setCurrentPath] = useState('');
  const [entries, setEntries] = useState<CloudFileEntry[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [isUpdating, setIsUpdating] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const [viewMode, setViewMode] = useState<CloudViewMode>(() => readSavedCloudViewMode());
  const [sortState, setSortState] = useState<CloudSortState>(() => readSavedCloudSort());

  const [searchQuery, setSearchQuery] = useState('');
  const [debouncedQuery, setDebouncedQuery] = useState('');
  const [cachedSubfolderEntries, setCachedSubfolderEntries] = useState<CloudFileEntry[]>([]);
  const [remoteSearchResults, setRemoteSearchResults] = useState<CloudFileEntry[] | null>(null);
  const [isSearchingRemote, setIsSearchingRemote] = useState(false);

  const loadSeqRef = useRef(0);
  const searchSeqRef = useRef(0);
  const tRef = useRef(t);
  tRef.current = t;

  const loadDirectory = useCallback(
    async (rawPath: string, options?: { explicitRefresh?: boolean }) => {
      const normalized = normalizeCachedDirectoryPath(rawPath);
      const seq = ++loadSeqRef.current;
      const explicitRefresh = Boolean(options?.explicitRefresh);

      setCurrentPath(normalized);
      setErrorMsg(null);

      let hadCached = false;
      try {
        const cached = await getCachedDirectoryListing(sourceProvider.sourceId, normalized);
        if (loadSeqRef.current !== seq) return;
        if (cached) {
          hadCached = true;
          setEntries(filterSupportedEntries(cached.entries));
          setLoading(false);
          setIsUpdating(true);
        } else {
          setEntries(null);
          setLoading(true);
          setIsUpdating(false);
        }
      } catch {
        if (loadSeqRef.current !== seq) return;
        setEntries(null);
        setLoading(true);
        setIsUpdating(false);
      }

      try {
        const live = await sourceProvider.listDirectory(normalized);
        const filtered = filterSupportedEntries(live);
        await putCachedDirectoryListing(sourceProvider.sourceId, normalized, filtered).catch(
          () => {}
        );
        if (loadSeqRef.current !== seq) return;
        setEntries(filtered);
        setErrorMsg(null);
      } catch (err) {
        if (loadSeqRef.current !== seq) return;
        if (isNotFoundCloudError(err)) {
          await evictDirectoryCachePrefix(sourceProvider.sourceId, normalized).catch(() => {});
          setEntries([]);
          setErrorMsg(formatCloudError(err, tRef.current));
        } else {
          console.error('[CloudBrowserView] Directory load failed:', err);
          if (!hadCached || explicitRefresh) {
            setErrorMsg(formatCloudError(err, tRef.current));
          }
        }
      } finally {
        if (loadSeqRef.current === seq) {
          setLoading(false);
          setIsUpdating(false);
        }
      }
    },
    [sourceProvider]
  );

  useEffect(() => {
    setSearchQuery('');
    setDebouncedQuery('');
    setRemoteSearchResults(null);
    setCachedSubfolderEntries([]);
    void loadDirectory('');
  }, [sourceProvider, loadDirectory]);

  // Debounce search query
  useEffect(() => {
    const trimmed = searchQuery.trim();
    if (!trimmed) {
      setDebouncedQuery('');
      setRemoteSearchResults(null);
      setIsSearchingRemote(false);
      return;
    }
    const timer = window.setTimeout(() => {
      setDebouncedQuery(trimmed);
    }, SEARCH_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [searchQuery]);

  // Keep snapshot of locally cached directories for this account while searching
  useEffect(() => {
    if (!searchQuery.trim()) return;
    let active = true;
    void listCachedDirectoriesForAccount(sourceProvider.sourceId)
      .then((records) => {
        if (!active) return;
        const flat: CloudFileEntry[] = [];
        for (const rec of records) {
          flat.push(...rec.entries);
        }
        setCachedSubfolderEntries(filterSupportedEntries(flat));
      })
      .catch(() => {
        if (active) setCachedSubfolderEntries([]);
      });
    return () => {
      active = false;
    };
  }, [searchQuery, sourceProvider.sourceId, entries]);

  // Execute provider native searchFiles when available
  useEffect(() => {
    const trimmed = debouncedQuery.trim();
    if (!trimmed || typeof sourceProvider.searchFiles !== 'function') {
      setRemoteSearchResults(null);
      setIsSearchingRemote(false);
      return;
    }
    const mySeq = ++searchSeqRef.current;
    setIsSearchingRemote(true);
    void sourceProvider
      .searchFiles(trimmed, currentPath)
      .then((found) => {
        if (searchSeqRef.current !== mySeq) return;
        setRemoteSearchResults(filterSupportedEntries(found));
      })
      .catch((err) => {
        if (searchSeqRef.current !== mySeq) return;
        console.warn('[CloudBrowserView] Remote search failed, keeping local matches:', err);
        setRemoteSearchResults(null);
      })
      .finally(() => {
        if (searchSeqRef.current === mySeq) {
          setIsSearchingRemote(false);
        }
      });
  }, [debouncedQuery, currentPath, sourceProvider]);

  const localSearchMatches = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return [];
    const seen = new Map<string, CloudFileEntry>();
    for (const item of [...(entries ?? []), ...cachedSubfolderEntries]) {
      const key = item.relativePath.toLowerCase();
      if (!seen.has(key)) {
        seen.set(key, item);
      }
    }
    const matched: CloudFileEntry[] = [];
    for (const item of seen.values()) {
      if (
        item.name.toLowerCase().includes(q) ||
        item.relativePath.toLowerCase().includes(q)
      ) {
        matched.push(item);
      }
    }
    return matched;
  }, [searchQuery, entries, cachedSubfolderEntries]);

  const isSearchActive = searchQuery.trim().length > 0;

  const displayedEntries = useMemo(() => {
    const rawList = isSearchActive
      ? remoteSearchResults ?? localSearchMatches
      : entries ?? [];
    return sortCloudEntries(rawList, sortState.field, sortState.dir);
  }, [isSearchActive, remoteSearchResults, localSearchMatches, entries, sortState]);

  const cachedByRelativePath = useMemo(() => {
    const map = new Map<string, BookMetadata>();
    const prefix = `cloud/${sourceProvider.sourceId}/`.toLowerCase();
    for (const book of cachedBooks) {
      const basePath = book.relativePath.includes('::')
        ? book.relativePath.slice(0, book.relativePath.indexOf('::'))
        : book.relativePath;
      const lower = basePath.toLowerCase();
      if (lower.startsWith(prefix)) {
        map.set(lower.slice(prefix.length), book);
      } else if (book.sourceId === sourceProvider.sourceId) {
        map.set(lower, book);
      }
    }
    return map;
  }, [cachedBooks, sourceProvider.sourceId]);

  const breadcrumbs = currentPath ? currentPath.split('/').filter(Boolean) : [];

  const handleViewModeChange = (nextMode: CloudViewMode) => {
    setViewMode(nextMode);
    saveCloudViewMode(nextMode);
  };

  const handleSortFieldChange = (nextField: CloudSortField) => {
    const defaultDir: CloudSortDirection = nextField === 'name' ? 'asc' : 'desc';
    const nextSort: CloudSortState = { field: nextField, dir: defaultDir };
    setSortState(nextSort);
    saveCloudSort(nextSort);
  };

  const toggleSortDirection = () => {
    const nextSort: CloudSortState = {
      field: sortState.field,
      dir: sortState.dir === 'asc' ? 'desc' : 'asc',
    };
    setSortState(nextSort);
    saveCloudSort(nextSort);
  };

  const handleSortColumnClick = (field: CloudSortField) => {
    if (sortState.field === field) {
      toggleSortDirection();
    } else {
      handleSortFieldChange(field);
    }
  };

  const handleEntryClick = (entry: CloudFileEntry) => {
    if (entry.isFolder) {
      setSearchQuery('');
      setDebouncedQuery('');
      setRemoteSearchResults(null);
      void loadDirectory(entry.relativePath);
      return;
    }
    if (!busy) {
      onOpenCloudBook(entry);
    }
  };

  const getEntryMetaInfo = (entry: CloudFileEntry) => {
    if (entry.isFolder) {
      return {
        cachedMeta: undefined,
        pct: null as number | null,
        typeLabel: t('library.typeFolder'),
        dateLabel: formatShortDate(entry.mtime),
      };
    }
    const cachedMeta = cachedByRelativePath.get(entry.relativePath.toLowerCase());
    const progressMatch = matchRemoteEntryProgress(progressIndex, {
      relativePath: entry.relativePath,
      name: entry.name,
      providerHash: entry.providerHash,
      providerHashKey: sourceProvider.sourceId,
    });
    const pct = progressMatch ? Math.round(progressMatch.entry.p * 10) / 10 : null;
    return {
      cachedMeta,
      pct,
      typeLabel: getFileExtensionLabel(entry.name),
      dateLabel: formatShortDate(entry.mtime),
    };
  };

  const renderEntryIcon = (entry: CloudFileEntry, large = false) => {
    const cls = large ? 'cloud-entry-icon-lg' : 'ui-icon';
    return entry.isFolder ? <FolderIcon className={cls} /> : <LocalFileIcon className={cls} />;
  };

  const renderPinOrDownloadButton = (entry: CloudFileEntry, cachedMeta?: BookMetadata) => {
    if (entry.isFolder) return null;
    return (
      <button
        type="button"
        class={`nav-btn icon-only-btn ${cachedMeta?.isPinned ? 'pin-icon-btn-active' : ''}`}
        data-testid={`cloud-cache-pin-${entry.name}`}
        title={
          cachedMeta
            ? cachedMeta.isPinned
              ? t('library.unpin')
              : t('library.pin')
            : t('library.cacheOffline')
        }
        aria-label={
          cachedMeta
            ? cachedMeta.isPinned
              ? t('library.unpin')
              : t('library.pin')
            : t('library.cacheOffline')
        }
        disabled={busy}
        onClick={(e) => {
          e.stopPropagation();
          onCacheOrPinCloudBook(entry, cachedMeta);
        }}
      >
        {cachedMeta ? (
          <PinIcon pinned={cachedMeta.isPinned} className="ui-icon" />
        ) : (
          <DownloadIcon className="ui-icon" />
        )}
      </button>
    );
  };

  const renderProgressAndCacheInline = (
    entry: CloudFileEntry,
    pct: number | null,
    cachedMeta?: BookMetadata
  ) => (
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
    </>
  );

  return (
    <section class="card" data-testid="cloud-browser-view">
      <div class="cloud-browser-header">
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', minWidth: 0 }}>
          <button
            type="button"
            class="nav-btn"
            data-testid="cloud-back-btn"
            aria-label={t('reader.backToLibrary')}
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

        <button
          type="button"
          class="nav-btn"
          data-testid="cloud-refresh-btn"
          disabled={loading || isUpdating}
          onClick={() => void loadDirectory(currentPath, { explicitRefresh: true })}
        >
          <RefreshIcon className={`ui-icon ${isUpdating ? 'icon-spin' : ''}`} />{' '}
          <span>{t('library.refreshFolder')}</span>
        </button>
      </div>

      {lookupHint && (
        <div class="status-banner" role="status" data-testid="cloud-lookup-hint">
          {t('library.cloudLookingFor', { target: lookupHint })}
        </div>
      )}

      {/* Search + Explorer View Mode & Sort Toolbar */}
      <div class="cloud-explorer-toolbar">
        <div class="cloud-search-box">
          <SearchIcon className="ui-icon cloud-search-icon" />
          <input
            type="search"
            class="text-input cloud-search-input"
            data-testid="cloud-search-input"
            placeholder={t('library.searchCloudPlaceholder')}
            aria-label={t('library.searchCloudPlaceholder')}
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
              onClick={() => {
                setSearchQuery('');
                setDebouncedQuery('');
                setRemoteSearchResults(null);
              }}
            >
              ×
            </button>
          )}
        </div>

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
              <option value="details">{t('library.viewDetails')}</option>
              <option value="list">{t('library.viewList')}</option>
              <option value="tiles">{t('library.viewTiles')}</option>
              <option value="icons">{t('library.viewLargeIcons')}</option>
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
        </div>
      </div>

      <nav class="cloud-breadcrumbs" aria-label="Folder breadcrumbs">
        <button
          type="button"
          class={`cloud-crumb-btn ${currentPath === '' ? 'cloud-crumb-active' : ''}`}
          onClick={() => {
            setSearchQuery('');
            void loadDirectory('');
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
                  void loadDirectory(targetPath);
                }}
              >
                {seg}
              </button>
            </span>
          );
        })}
      </nav>

      {isSearchingRemote && (
        <div class="status-banner" role="status" data-testid="cloud-search-status">
          {t('library.searchingCloud')}
        </div>
      )}

      {errorMsg && (
        <div class="error-banner" role="alert" data-testid="cloud-browser-error">
          {errorMsg}
        </div>
      )}

      {loading && entries === null && !isSearchActive ? (
        <p class="muted" data-testid="cloud-loading">
          {t('common.loading')}
        </p>
      ) : displayedEntries.length === 0 ? (
        <p class="muted" data-testid="cloud-empty">
          {isSearchActive ? t('library.searchEmpty') : t('library.catalogEmpty')}
        </p>
      ) : viewMode === 'details' ? (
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
              {displayedEntries.map((entry) => {
                const { cachedMeta, pct, typeLabel, dateLabel } = getEntryMetaInfo(entry);
                return (
                  <tr
                    key={entry.relativePath}
                    class="cloud-details-row"
                    data-testid={
                      entry.isFolder ? `cloud-folder-${entry.name}` : `cloud-file-${entry.name}`
                    }
                    onClick={() => handleEntryClick(entry)}
                  >
                    <td>
                      <div class="cloud-details-name-cell">
                        {renderEntryIcon(entry)}
                        <div style={{ minWidth: 0 }}>
                          <div class="cloud-entry-name-truncate">{entry.name}</div>
                          {isSearchActive && entry.relativePath !== entry.name && (
                            <div class="muted cloud-entry-subpath">{entry.relativePath}</div>
                          )}
                        </div>
                        {renderProgressAndCacheInline(entry, pct, cachedMeta)}
                      </div>
                    </td>
                    <td class="muted cloud-col-mtime">{dateLabel || '—'}</td>
                    <td class="muted cloud-col-size">
                      {entry.isFolder ? '—' : formatBytes(entry.size)}
                    </td>
                    <td class="muted cloud-col-type">{typeLabel}</td>
                    <td class="cloud-col-act" onClick={(e) => e.stopPropagation()}>
                      {renderPinOrDownloadButton(entry, cachedMeta)}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      ) : (
        <ul
          class={`cloud-entries-grid cloud-entries-${viewMode}`}
          data-testid="cloud-entries-list"
          data-view-mode={viewMode}
        >
          {displayedEntries.map((entry) => {
            const { cachedMeta, pct, typeLabel, dateLabel } = getEntryMetaInfo(entry);
            return (
              <li
                key={entry.relativePath}
                class={`cloud-entry-card cloud-entry-${viewMode}`}
                data-testid={
                  entry.isFolder ? `cloud-folder-${entry.name}` : `cloud-file-${entry.name}`
                }
                onClick={() => handleEntryClick(entry)}
              >
                <div class={viewMode === 'icons' ? 'cloud-icon-wrap-lg' : 'cloud-folder-icon-wrap'}>
                  {renderEntryIcon(entry, viewMode === 'icons')}
                </div>

                <div class="cloud-entry-body">
                  <div class="cloud-entry-title">{entry.name}</div>
                  {isSearchActive && entry.relativePath !== entry.name && (
                    <div class="muted cloud-entry-subpath">{entry.relativePath}</div>
                  )}
                  <div class="cloud-entry-meta muted">
                    {entry.isFolder ? (
                      <>
                        <span>{typeLabel}</span>
                        {dateLabel && viewMode === 'tiles' && <span> • {dateLabel}</span>}
                      </>
                    ) : (
                      <>
                        <span>{formatBytes(entry.size)}</span>
                        {viewMode === 'list' && <span> • {typeLabel}</span>}
                        {viewMode === 'tiles' && dateLabel && <span> • {dateLabel}</span>}
                        {pct !== null && (
                          <>
                            {' • '}
                            {renderProgressAndCacheInline(entry, pct, cachedMeta)}
                          </>
                        )}
                        {pct === null && cachedMeta && (
                          <>
                            {' '}
                            {renderProgressAndCacheInline(entry, null, cachedMeta)}
                          </>
                        )}
                      </>
                    )}
                  </div>
                </div>

                {!entry.isFolder && (
                  <div class="cloud-entry-pin-slot" onClick={(e) => e.stopPropagation()}>
                    {renderPinOrDownloadButton(entry, cachedMeta)}
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
