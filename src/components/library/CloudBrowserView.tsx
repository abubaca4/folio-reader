import { useEffect, useMemo, useState } from 'preact/hooks';
import {
  BackHistoryIcon,
  DownloadIcon,
  DropboxIcon,
  FolderIcon,
  PinIcon,
  RefreshIcon,
  WebDavServerIcon,
} from '@/components/icons';
import { useI18n } from '@/i18n';
import { formatCloudError } from '@/storage';
import type { BookSourceProvider, CloudFileEntry } from '@/storage/providers';
import {
  type CloudSyncEngine,
  isSupportedCatalogFileName,
  matchRemoteEntryProgress,
  type ProgressIndexEntry,
  type SourceCatalogFile,
} from '@/sync';
import type { BookMetadata } from '@/types/book';
import { formatBytes } from '@/utils/formatBytes';

export interface CloudBrowserViewProps {
  sourceProvider: BookSourceProvider;
  syncEngine: CloudSyncEngine | null;
  cachedBooks: BookMetadata[];
  progressIndex: readonly ProgressIndexEntry[];
  busy: boolean;
  lookupHint?: string | null;
  onBack: () => void;
  onOpenCloudBook: (entry: CloudFileEntry) => void;
  onCacheOrPinCloudBook: (entry: CloudFileEntry, cachedMeta?: BookMetadata) => void;
  onCatalogRefreshed: (catalog: SourceCatalogFile) => void;
}

function buildDirectoryViewFromCatalog(
  catalog: SourceCatalogFile,
  currentFolder: string
): CloudFileEntry[] {
  const prefix = currentFolder ? `${currentFolder.replace(/^\/+|\/+$/g, '')}/` : '';
  const folderNames = new Set<string>();
  const files: CloudFileEntry[] = [];

  for (const item of catalog.entries) {
    const rel = item.relativePath.replace(/^\/+/, '');
    if (prefix && !rel.startsWith(prefix)) continue;
    const remainder = prefix ? rel.slice(prefix.length) : rel;
    if (!remainder) continue;

    const slashIdx = remainder.indexOf('/');
    if (slashIdx >= 0) {
      const subFolderName = remainder.slice(0, slashIdx);
      if (subFolderName) folderNames.add(subFolderName);
    } else {
      files.push({
        id: item.id,
        name: item.name,
        relativePath: item.relativePath,
        isFolder: false,
        size: item.size,
        mtime: item.mtime,
        eTag: item.eTag,
        providerHash: item.providerHash,
      });
    }
  }

  const folderEntries: CloudFileEntry[] = Array.from(folderNames)
    .sort((a, b) => a.localeCompare(b))
    .map((name) => {
      const relativePath = prefix ? `${prefix}${name}` : name;
      return {
        id: `folder:${relativePath}`,
        name,
        relativePath,
        isFolder: true,
        size: 0,
        mtime: 0,
      };
    });

  files.sort((a, b) => a.name.localeCompare(b.name));
  return [...folderEntries, ...files];
}

function sortLiveEntries(items: CloudFileEntry[]): CloudFileEntry[] {
  const folders = items
    .filter((i) => i.isFolder)
    .sort((a, b) => a.name.localeCompare(b.name));
  const files = items
    .filter((i) => !i.isFolder && isSupportedCatalogFileName(i.name))
    .sort((a, b) => a.name.localeCompare(b.name));
  return [...folders, ...files];
}

export function CloudBrowserView({
  sourceProvider,
  syncEngine,
  cachedBooks,
  progressIndex,
  busy,
  lookupHint,
  onBack,
  onOpenCloudBook,
  onCacheOrPinCloudBook,
  onCatalogRefreshed,
}: CloudBrowserViewProps) {
  const { t } = useI18n();
  const [currentPath, setCurrentPath] = useState('');
  const [catalog, setCatalog] = useState<SourceCatalogFile | null>(null);
  const [liveEntries, setLiveEntries] = useState<CloudFileEntry[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshingCatalog, setRefreshingCatalog] = useState(false);
  const [refreshProgress, setRefreshProgress] = useState<{ folders: number; books: number } | null>(
    null
  );
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setErrorMsg(null);
    setCurrentPath('');
    setCatalog(null);
    setLiveEntries(null);

    void (async () => {
      try {
        const cachedCat = syncEngine
          ? await syncEngine.readCachedSourceCatalog(sourceProvider.sourceId)
          : null;
        if (!active) return;
        if (cachedCat) {
          setCatalog(cachedCat);
          setLoading(false);
          return;
        }
        const live = await sourceProvider.listDirectory('');
        if (!active) return;
        setLiveEntries(sortLiveEntries(live));
      } catch (err) {
        if (!active) return;
        console.error('[CloudBrowserView] Directory load failed:', err);
        setErrorMsg(formatCloudError(err, t));
      } finally {
        if (active) setLoading(false);
      }
    })();

    return () => {
      active = false;
    };
  }, [sourceProvider, syncEngine]);

  const navigateFolder = async (folderPath: string) => {
    setCurrentPath(folderPath);
    if (catalog) return;

    setLoading(true);
    setErrorMsg(null);
    try {
      const live = await sourceProvider.listDirectory(folderPath);
      setLiveEntries(sortLiveEntries(live));
    } catch (err) {
      console.error('[CloudBrowserView] Navigate folder failed:', err);
      setErrorMsg(formatCloudError(err, t));
    } finally {
      setLoading(false);
    }
  };

  const handleRefreshCatalog = async () => {
    if (!syncEngine || refreshingCatalog) return;
    setRefreshingCatalog(true);
    setErrorMsg(null);
    setRefreshProgress({ folders: 0, books: 0 });
    try {
      const updated = await syncEngine.refreshSourceCatalog(sourceProvider, {
        onProgress: (p) => setRefreshProgress({ folders: p.scannedFolders, books: p.foundBooks }),
      });
      setCatalog(updated);
      setLiveEntries(null);
      onCatalogRefreshed(updated);
    } catch (err) {
      console.error('[CloudBrowserView] Refresh catalog failed:', err);
      setErrorMsg(formatCloudError(err, t));
    } finally {
      setRefreshingCatalog(false);
      setRefreshProgress(null);
    }
  };

  const displayedEntries = useMemo(() => {
    if (catalog) {
      return buildDirectoryViewFromCatalog(catalog, currentPath);
    }
    return liveEntries ?? [];
  }, [catalog, liveEntries, currentPath]);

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
            <h1 style={{ margin: 0, fontSize: '1.15rem', display: 'flex', alignItems: 'center', gap: '6px' }}>
              {sourceProvider.providerType === 'dropbox' ? (
                <DropboxIcon className="ui-icon" />
              ) : sourceProvider.providerType === 'webdav' ? (
                <WebDavServerIcon className="ui-icon" />
              ) : null}
              <span>{sourceProvider.displayName}</span>
            </h1>
            <div class="muted" style={{ fontSize: '0.78rem' }}>
              {catalog ? t('library.catalogFromCache') : t('library.catalogLiveFallback')}
            </div>
          </div>
        </div>

        <button
          type="button"
          class="nav-btn"
          data-testid="refresh-catalog-btn"
          disabled={refreshingCatalog || !syncEngine}
          onClick={() => void handleRefreshCatalog()}
        >
          <RefreshIcon className="ui-icon" />{' '}
          <span>{t('library.refreshCatalog')}</span>
        </button>
      </div>

      <nav class="cloud-breadcrumbs" aria-label="Folder breadcrumbs">
        <button
          type="button"
          class={`cloud-crumb-btn ${currentPath === '' ? 'cloud-crumb-active' : ''}`}
          onClick={() => void navigateFolder('')}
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
                onClick={() => void navigateFolder(targetPath)}
              >
                {seg}
              </button>
            </span>
          );
        })}
      </nav>

      {lookupHint && (
        <div class="status-banner" role="status" data-testid="cloud-lookup-hint">
          {t('library.cloudLookingFor', { target: lookupHint })}
        </div>
      )}

      {refreshProgress && (
        <div class="status-banner" role="status" data-testid="catalog-refresh-status">
          {t('library.refreshingCatalog', {
            folders: refreshProgress.folders,
            books: refreshProgress.books,
          })}
        </div>
      )}

      {errorMsg && (
        <div class="error-banner" role="alert">
          {errorMsg}
        </div>
      )}

      {loading ? (
        <p class="muted">{t('common.loading')}</p>
      ) : displayedEntries.length === 0 ? (
        <p class="muted">{t('library.catalogEmpty')}</p>
      ) : (
        <ul class="book-list" data-testid="cloud-entries-list">
          {displayedEntries.map((entry) => {
            if (entry.isFolder) {
              return (
                <li
                  key={entry.relativePath}
                  class="book-row book-row-clickable"
                  data-testid={`cloud-folder-${entry.name}`}
                  onClick={() => void navigateFolder(entry.relativePath)}
                >
                  <div class="cloud-folder-icon-wrap" aria-hidden="true">
                    <FolderIcon className="ui-icon" />
                  </div>
                  <div class="book-row-info">
                    <div class="book-row-title">{entry.name}</div>
                  </div>
                </li>
              );
            }

            const cachedMeta = cachedByRelativePath.get(entry.relativePath.toLowerCase());
            const progressMatch = matchRemoteEntryProgress(progressIndex, {
              relativePath: entry.relativePath,
              name: entry.name,
              providerHash: entry.providerHash,
              providerHashKey: sourceProvider.sourceId,
            });
            const pct = progressMatch ? Math.round(progressMatch.entry.p * 10) / 10 : null;

            return (
              <li
                key={entry.relativePath}
                class="book-row book-row-clickable"
                data-testid={`cloud-file-${entry.name}`}
                onClick={() => {
                  if (!busy) onOpenCloudBook(entry);
                }}
              >
                <div class="book-row-info">
                  <div class="book-row-title">{entry.name}</div>
                  <div class="book-row-meta">
                    <span>{formatBytes(entry.size)}</span>
                    {pct !== null && (
                      <>
                        {' • '}
                        <strong data-testid={`cloud-progress-${entry.name}`}>
                          {t('library.percentComplete', { percent: pct })}
                        </strong>
                      </>
                    )}
                    {cachedMeta && (
                      <>
                        {' • '}
                        <span class={cachedMeta.isPinned ? 'badge-pinned' : 'badge-cached-green'}>
                          {cachedMeta.isPinned ? t('library.pinned') : t('library.cached')}
                        </span>
                      </>
                    )}
                  </div>
                </div>

                <div
                  class="book-row-compact-actions"
                  onClick={(e) => e.stopPropagation()}
                >
                  <button
                    type="button"
                    class={`nav-btn icon-only-btn ${cachedMeta?.isPinned ? 'pin-icon-btn-active' : ''}`}
                    data-testid={`cloud-cache-pin-${entry.name}`}
                    title={cachedMeta ? (cachedMeta.isPinned ? t('library.unpin') : t('library.pin')) : t('library.cacheOffline')}
                    aria-label={cachedMeta ? (cachedMeta.isPinned ? t('library.unpin') : t('library.pin')) : t('library.cacheOffline')}
                    disabled={busy}
                    onClick={() => onCacheOrPinCloudBook(entry, cachedMeta)}
                  >
                    {cachedMeta ? (
                      <PinIcon pinned={cachedMeta.isPinned} className="ui-icon" />
                    ) : (
                      <DownloadIcon className="ui-icon" />
                    )}
                  </button>
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
