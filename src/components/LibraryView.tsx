import type { ComponentChildren } from 'preact';
import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import {
  CloudIcon,
  DropboxIcon,
  MenuIcon,
  MoreVerticalIcon,
  PinIcon,
} from '@/components/icons';
import { BookContextMenu } from '@/components/library/BookContextMenu';
import { CloudBrowserView } from '@/components/library/CloudBrowserView';
import { CloudConnectionsModal } from '@/components/library/CloudConnectionsModal';
import {
  type DevTestBookItem,
  LibrarySideDrawer,
} from '@/components/library/LibrarySideDrawer';
import { BookPropertiesModal } from '@/components/reader/BookPropertiesModal';
import { useI18n } from '@/i18n';
import type { IngestResult, ParseProgress, ZipBookEntry } from '@/parsers';
import { importArchiveEntryFromOpfs, importBookStream } from '@/parsers/parserClient';
import { navigateTo } from '@/router/hashRouter';
import {
  CacheManager,
  getAsset,
  getConnectionStore,
  listBooks,
  listBookStates,
  parseSourceUri,
  type StorageBreakdown,
  stripLocalCloudCachePrefix,
} from '@/storage';
import type { CloudFileEntry } from '@/storage/providers';
import {
  getCloudSyncEngine,
  matchBookIdentity,
  openOrCacheCloudBook,
  type ProgressIndexEntry,
  type RecentBookEntry,
} from '@/sync';
import type { BookFormat, BookMetadata, BookStateRecord, ZipCodepage } from '@/types/book';
import { formatBytes } from '@/utils/formatBytes';

const ZIP_CODEPAGE_KEY = 'folio-reader-zip-codepage-v1';

function loadSavedZipCodepage(): ZipCodepage {
  try {
    const val = window.localStorage?.getItem(ZIP_CODEPAGE_KEY);
    if (val === 'auto' || val === 'utf-8' || val === 'cp866' || val === 'windows-1251') {
      return val;
    }
  } catch {
    // Ignore storage read errors.
  }
  return 'auto';
}

function saveZipCodepage(cp: ZipCodepage): void {
  try {
    window.localStorage?.setItem(ZIP_CODEPAGE_KEY, cp);
  } catch {
    // Ignore storage write errors.
  }
}

function inferFormatFromName(fileName: string): BookFormat {
  return fileName.toLowerCase().includes('.epub') ? 'epub' : 'fb2';
}

function formatShortDate(ts: number): string {
  if (!ts) return '';
  try {
    return new Date(ts).toLocaleDateString([], { month: 'short', day: 'numeric' });
  } catch {
    return '';
  }
}

interface UnifiedHistoryItem {
  key: string;
  title: string;
  author?: string;
  format: BookFormat;
  fileSize?: number;
  percent: number;
  lastReadAt: number;
  isCached: boolean;
  isPinned: boolean;
  localBook?: BookMetadata;
  bookId?: string;
  sourceId?: string;
  sourceUri?: string;
  relativePath?: string;
  fileName: string;
  providerType?: string;
}

function BookCoverThumb({ book }: { book?: BookMetadata; format: BookFormat }) {
  const [url, setUrl] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    let objectUrl: string | null = null;
    if (!book?.coverAssetId) {
      setUrl(null);
      return;
    }
    void getAsset(book.pathHash, book.coverAssetId).then((asset) => {
      if (!active || !asset) return;
      objectUrl = URL.createObjectURL(asset.blob);
      setUrl(objectUrl);
    });
    return () => {
      active = false;
      if (objectUrl) {
        URL.revokeObjectURL(objectUrl);
      }
    };
  }, [book?.pathHash, book?.coverAssetId]);

  if (!url) {
    return (
      <div class="book-cover-placeholder" aria-hidden="true">
        {(book?.format ?? 'fb2').toUpperCase()}
      </div>
    );
  }

  return <img src={url} alt="" class="book-cover-img" />;
}

export interface LibraryViewProps {
  /** Incremented by parent App bottom-bar Menu button to toggle the Library Side Drawer */
  openMenuSeq?: number;
  /** True when rendered inside App shell that already renders bottom-bar Menu button */
  hasBottomMenuButton?: boolean;
  children?: ComponentChildren;
}

export function LibraryView({ openMenuSeq = 0, hasBottomMenuButton = false }: LibraryViewProps) {
  const { t } = useI18n();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const longPressTimerRef = useRef<number | null>(null);
  const longPressPointRef = useRef<{ x: number; y: number } | null>(null);
  const suppressNextClickRef = useRef(false);
  const prevMenuSeqRef = useRef(openMenuSeq);

  const [books, setBooks] = useState<BookMetadata[]>([]);
  const [historyItems, setHistoryItems] = useState<UnifiedHistoryItem[]>([]);
  const [progressIndex, setProgressIndex] = useState<ProgressIndexEntry[]>([]);
  const [storageBreakdown, setStorageBreakdown] = useState<StorageBreakdown>({
    bookCount: 0,
    pinnedBookCount: 0,
    unpinnedBookCount: 0,
    bookCacheBytes: 0,
    unpinnedBookCacheBytes: 0,
    readingStatesCount: 0,
    readingStatesBytes: 0,
    customAssetsCount: 0,
    customAssetsBytes: 0,
    appShellBytes: 0,
    totalBrowserUsageBytes: 0,
    quotaBytes: 0,
    availableBytes: 0,
    persisted: false,
  });

  const [drawerOpen, setDrawerOpen] = useState(false);
  const [connectionsOpen, setConnectionsOpen] = useState(false);
  const [activeCloudSourceId, setActiveCloudSourceId] = useState<string | null>(null);
  const [showClearConfirm, setShowClearConfirm] = useState(false);
  const [contextItem, setContextItem] = useState<UnifiedHistoryItem | null>(null);
  const [propertiesBook, setPropertiesBook] = useState<BookMetadata | null>(null);

  const [devBooks, setDevBooks] = useState<DevTestBookItem[]>([]);
  const [zipCodepage, setZipCodepage] = useState<ZipCodepage>(() => loadSavedZipCodepage());
  const [isDragging, setIsDragging] = useState(false);
  const [busyLabel, setBusyLabel] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [isSyncingDrawer, setIsSyncingDrawer] = useState(false);
  const [toastMsg, setToastMsg] = useState<string | null>(null);
  const toastTimerRef = useRef<number | null>(null);
  const [archiveChoice, setArchiveChoice] = useState<{
    opfsKey: string;
    archivePath: string;
    archiveName: string;
    entries: ZipBookEntry[];
  } | null>(null);

  useEffect(() => {
    if (openMenuSeq !== prevMenuSeqRef.current) {
      prevMenuSeqRef.current = openMenuSeq;
      setDrawerOpen((v) => !v);
    }
  }, [openMenuSeq]);

  const refreshLibrary = useCallback(async () => {
    const cacheMgr = new CacheManager();
    const syncEngine = getCloudSyncEngine();
    const [cachedList, statesList, breakdown, idxList, recentList] = await Promise.all([
      listBooks(),
      listBookStates(),
      cacheMgr.getStorageBreakdown(),
      syncEngine ? syncEngine.getCachedOrLoadProgressIndex() : Promise.resolve<ProgressIndexEntry[]>([]),
      syncEngine ? syncEngine.getCachedOrLoadRecent() : Promise.resolve<RecentBookEntry[]>([]),
    ]);

    setBooks(cachedList);
    setProgressIndex(idxList);
    setStorageBreakdown(breakdown);

    const stateByHash = new Map<string, BookStateRecord>(
      statesList.map((s) => [s.pathHash, s])
    );

    const matchedIndexBookIds = new Set<string>();
    const merged: UnifiedHistoryItem[] = [];

    for (const book of cachedList) {
      const localState = stateByHash.get(book.pathHash);
      const matched =
        idxList.length > 0
          ? matchBookIdentity(idxList, {
              contentHash: book.contentHash,
              providerHash: book.providerHash,
              providerHashKey: book.sourceId,
              pathOrUri: book.sourceUri ?? book.relativePath,
              fileName: book.fileName,
              title: book.title,
              author: book.authors[0],
            })
          : null;
      const syncedEntry = matched?.entry;
      if (syncedEntry) {
        matchedIndexBookIds.add(syncedEntry.bookId);
      }

      const localPct = localState?.percent ?? 0;
      const localUpdated = localState?.updatedAt ?? 0;
      const remotePct = syncedEntry?.p ?? 0;
      const remoteUpdated = syncedEntry?.t ?? 0;
      const useRemoteMeta = remoteUpdated > localUpdated;

      const parsedUri = book.sourceUri ? parseSourceUri(book.sourceUri) : null;
      merged.push({
        key: `local:${book.pathHash}`,
        title: book.title,
        author: book.authors[0],
        format: book.format,
        fileSize: book.fileSize,
        percent: Math.round((useRemoteMeta ? remotePct : localPct) * 10) / 10,
        lastReadAt: Math.max(book.lastOpenedAt || 0, localUpdated, remoteUpdated),
        isCached: true,
        isPinned: book.isPinned,
        localBook: book,
        bookId: book.syncBookId ?? syncedEntry?.bookId,
        sourceId: book.sourceId,
        sourceUri: book.sourceUri ?? syncedEntry?.sourceUri,
        relativePath: book.relativePath,
        fileName: book.fileName,
        providerType: parsedUri?.providerType,
      });
    }

    // Merge cloud-only entries from recent.json and progress-index.json.gz
    const cloudByBookId = new Map<string, UnifiedHistoryItem>();
    for (const rec of recentList) {
      if (matchedIndexBookIds.has(rec.bookId)) continue;
      const parsedUri = rec.sourceUri ? parseSourceUri(rec.sourceUri) : null;
      const cleanRelPath = rec.relativePath
        ? stripLocalCloudCachePrefix(rec.relativePath)
        : parsedUri
          ? stripLocalCloudCachePrefix(parsedUri.relativePath)
          : undefined;
      cloudByBookId.set(rec.bookId, {
        key: `cloud:${rec.bookId}`,
        title: rec.title || rec.fileName,
        author: rec.author,
        format: inferFormatFromName(rec.fileName),
        percent: Math.round(rec.percent * 10) / 10,
        lastReadAt: rec.lastOpenedAt,
        isCached: false,
        isPinned: false,
        bookId: rec.bookId,
        sourceId: rec.sourceId,
        sourceUri: rec.sourceUri,
        relativePath: cleanRelPath,
        fileName: rec.fileName,
        providerType: parsedUri?.providerType ?? (rec.sourceId?.split(':')[0] || 'dropbox'),
      });
    }

    for (const idx of idxList) {
      if (matchedIndexBookIds.has(idx.bookId) || cloudByBookId.has(idx.bookId)) continue;
      const parsedUri = idx.sourceUri ? parseSourceUri(idx.sourceUri) : null;
      const cleanRelPath = parsedUri
        ? stripLocalCloudCachePrefix(parsedUri.relativePath)
        : idx.pathSuffix
          ? stripLocalCloudCachePrefix(idx.pathSuffix)
          : undefined;
      cloudByBookId.set(idx.bookId, {
        key: `cloud:${idx.bookId}`,
        title: idx.title || idx.fileName,
        author: idx.author,
        format: inferFormatFromName(idx.fileName),
        percent: Math.round(idx.p * 10) / 10,
        lastReadAt: idx.t,
        isCached: false,
        isPinned: false,
        bookId: idx.bookId,
        sourceUri: idx.sourceUri,
        relativePath: cleanRelPath,
        fileName: idx.fileName,
        providerType: parsedUri?.providerType ?? (idx.providerHashes ? Object.keys(idx.providerHashes)[0] : undefined),
      });
    }

    const combined = [...merged, ...cloudByBookId.values()].sort(
      (a, b) => b.lastReadAt - a.lastReadAt
    );
    setHistoryItems(combined);
  }, []);

  useEffect(() => {
    void refreshLibrary();
    void (async () => {
      try {
        const res = await fetch('./__dev-test-books/manifest.json');
        if (!res.ok) return;
        const data = (await res.json()) as { files?: DevTestBookItem[] };
        if (Array.isArray(data.files)) {
          setDevBooks(data.files);
        }
      } catch {
        // Dev endpoint is absent in production static builds.
      }
    })();

    const syncEngine = getCloudSyncEngine();
    if (!syncEngine) return;
    return syncEngine.subscribeEvents({
      onStatusChange: (st) => {
        if (!st.isSyncing && st.lastOutcome === 'synced') {
          void refreshLibrary();
        }
      },
    });
  }, [refreshLibrary]);

  const handleIngestResult = async (result: IngestResult, autoOpen: boolean) => {
    if (result.kind === 'archive-directory') {
      setArchiveChoice({
        opfsKey: result.opfsKey,
        archivePath: result.archivePath,
        archiveName: result.archiveName,
        entries: result.entries,
      });
      return;
    }
    await refreshLibrary();
    if (autoOpen) {
      navigateTo({ name: 'reader', pathHash: result.metadata.pathHash });
    }
  };

  const importLocalFiles = async (fileList: FileList | File[]) => {
    const files = Array.from(fileList);
    if (files.length === 0) return;
    setErrorMsg(null);
    for (let i = 0; i < files.length; i++) {
      const file = files[i]!;
      try {
        const onProgress = (prog: ParseProgress) => {
          setBusyLabel(t('library.parsingProgress', { name: file.name, percent: prog.percent }));
        };
        onProgress({ stage: 'reading', percent: 0 });
        const result = await importBookStream({
          relativePath: `local/${file.name}`,
          fileName: file.name,
          stream: file.stream(),
          totalSizeHint: file.size,
          zipCodepage,
          onProgress,
        });
        await handleIngestResult(result, files.length === 1);
      } catch (err) {
        setErrorMsg(
          t('library.parseError', {
            message: err instanceof Error ? err.message : String(err),
          })
        );
      } finally {
        setBusyLabel(null);
      }
    }
  };

  const importDevTestBook = async (entry: DevTestBookItem) => {
    setErrorMsg(null);
    try {
      const onProgress = (prog: ParseProgress) => {
        setBusyLabel(t('library.parsingProgress', { name: entry.name, percent: prog.percent }));
      };
      onProgress({ stage: 'reading', percent: 0 });
      const res = await fetch(`./__dev-test-books/${encodeURIComponent(entry.name)}`);
      if (!res.ok || !res.body) {
        throw new Error(`HTTP ${res.status}`);
      }
      const result = await importBookStream({
        relativePath: `test-books/${entry.name}`,
        fileName: entry.name,
        stream: res.body,
        totalSizeHint: entry.size,
        zipCodepage,
        onProgress,
      });
      await handleIngestResult(result, true);
    } catch (err) {
      setErrorMsg(
        t('library.parseError', {
          message: err instanceof Error ? err.message : String(err),
        })
      );
    } finally {
      setBusyLabel(null);
    }
  };

  const handlePickArchiveBook = async (entry: ZipBookEntry) => {
    if (!archiveChoice) return;
    setErrorMsg(null);
    try {
      const result = await importArchiveEntryFromOpfs({
        opfsKey: archiveChoice.opfsKey,
        relativePath: archiveChoice.archivePath,
        fileName: archiveChoice.archiveName,
        zipCodepage,
        archiveEntryIndex: entry.entryIndex,
        onProgress: (prog) => {
          setBusyLabel(
            t('library.parsingProgress', { name: entry.fileName, percent: prog.percent })
          );
        },
      });
      setArchiveChoice(null);
      await handleIngestResult(result, true);
    } catch (err) {
      setErrorMsg(
        t('library.parseError', {
          message: err instanceof Error ? err.message : String(err),
        })
      );
    } finally {
      setBusyLabel(null);
    }
  };

  const resolveProviderForCloudItem = async (item: {
    sourceId?: string;
    sourceUri?: string;
  }) => {
    const store = getConnectionStore();
    if (item.sourceId) {
      const direct = store.getBookSourceProvider(item.sourceId);
      if (direct && (await direct.isAuthenticated().catch(() => false))) {
        return direct;
      }
    }
    const parsedUri = item.sourceUri ? parseSourceUri(item.sourceUri) : null;
    const candidates = store.getBookSourceProviders();
    const connectionsById = new Map(store.getState().connections.map((c) => [c.sourceId, c]));

    if (parsedUri?.accountLabel) {
      const targetLabel = parsedUri.accountLabel.toLowerCase();
      for (const p of candidates) {
        if (p.providerType !== parsedUri.providerType) continue;
        const conn = connectionsById.get(p.sourceId);
        const acctMatch =
          conn?.accountLabel?.toLowerCase() === targetLabel ||
          p.displayName.toLowerCase().includes(targetLabel);
        if (acctMatch && (await p.isAuthenticated().catch(() => false))) {
          return p;
        }
      }
    }

    for (const p of candidates) {
      if (parsedUri && p.providerType !== parsedUri.providerType) continue;
      if (await p.isAuthenticated().catch(() => false)) {
        return p;
      }
    }

    const authedProviders = [];
    for (const p of candidates) {
      if (await p.isAuthenticated().catch(() => false)) {
        authedProviders.push(p);
      }
    }
    return authedProviders.length === 1 ? authedProviders[0]! : null;
  };

  const showToast = useCallback((message: string) => {
    setToastMsg(message);
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current);
    }
    toastTimerRef.current = window.setTimeout(() => {
      setToastMsg(null);
      toastTimerRef.current = null;
    }, 3200);
  }, []);

  useEffect(() => {
    return () => {
      if (toastTimerRef.current !== null) {
        window.clearTimeout(toastTimerRef.current);
      }
    };
  }, []);

  const handleManualLibrarySync = useCallback(async () => {
    const engine = getCloudSyncEngine();
    if (!engine || isSyncingDrawer) return;
    setIsSyncingDrawer(true);
    try {
      const res = await engine.syncNow({ forcePull: true, fullPush: true });
      await refreshLibrary();
      if (res.outcome === 'synced') {
        if (res.syncedBooks > 0 || res.pulledBooks > 0) {
          showToast(
            t('library.syncSummaryToast', {
              uploaded: res.syncedBooks,
              updated: res.pulledBooks,
            })
          );
        } else {
          showToast(t('reader.syncCompletedCloud'));
        }
      } else if (res.outcome === 'offline') {
        showToast(t('library.syncOfflineToast'));
      } else if (res.outcome === 'unauthenticated') {
        showToast(t('library.cloudNotConnectedError'));
      } else if (res.outcome === 'error') {
        showToast(t('reader.syncCloudError', { message: res.error ?? 'Unknown error' }));
      }
    } catch (err) {
      showToast(
        t('reader.syncCloudError', {
          message: err instanceof Error ? err.message : String(err),
        })
      );
    } finally {
      setIsSyncingDrawer(false);
    }
  }, [isSyncingDrawer, refreshLibrary, showToast, t]);

  const openCloudEntry = async (
    sourceProvider: NonNullable<ReturnType<ReturnType<typeof getConnectionStore>['getBookSourceProvider']>>,
    entry: CloudFileEntry,
    options?: { cacheOnly?: boolean; pinAfterCache?: boolean }
  ) => {
    setErrorMsg(null);
    try {
      setBusyLabel(t('library.downloadAndOpen', { name: entry.name }));
      const res = await openOrCacheCloudBook({
        sourceProvider,
        entry,
        zipCodepage,
        pinAfterCache: options?.pinAfterCache,
        syncEngine: getCloudSyncEngine(),
        onProgress: (prog) => {
          setBusyLabel(t('library.parsingProgress', { name: entry.name, percent: prog.percent }));
        },
      });
      if (res.kind === 'archive-directory') {
        setArchiveChoice({
          opfsKey: res.opfsKey,
          archivePath: res.archivePath,
          archiveName: res.archiveName,
          entries: res.entries,
        });
        return;
      }
      await refreshLibrary();
      if (!options?.cacheOnly) {
        navigateTo({ name: 'reader', pathHash: res.metadata.pathHash });
      }
    } catch (err) {
      setErrorMsg(
        t('library.parseError', {
          message: err instanceof Error ? err.message : String(err),
        })
      );
    } finally {
      setBusyLabel(null);
    }
  };

  const handleOpenHistoryItem = async (item: UnifiedHistoryItem) => {
    if (item.localBook) {
      navigateTo({ name: 'reader', pathHash: item.localBook.pathHash });
      return;
    }
    if (!item.relativePath) return;
    const provider = await resolveProviderForCloudItem(item);
    if (!provider) {
      setErrorMsg(t('library.cloudNotConnectedError'));
      return;
    }
    await openCloudEntry(provider, {
      id: item.bookId ?? item.relativePath,
      name: item.fileName,
      relativePath: stripLocalCloudCachePrefix(item.relativePath),
      isFolder: false,
      size: item.fileSize ?? 0,
      mtime: item.lastReadAt,
    });
  };

  const handleTogglePinHistoryItem = async (item: UnifiedHistoryItem) => {
    const cacheMgr = new CacheManager();
    if (item.localBook) {
      await cacheMgr.setPinned(item.localBook.pathHash, !item.localBook.isPinned);
      await refreshLibrary();
      return;
    }
    if (!item.relativePath) return;
    const provider = await resolveProviderForCloudItem(item);
    if (!provider) {
      setErrorMsg(t('library.cloudNotConnectedError'));
      return;
    }
    await openCloudEntry(
      provider,
      {
        id: item.bookId ?? item.relativePath,
        name: item.fileName,
        relativePath: stripLocalCloudCachePrefix(item.relativePath),
        isFolder: false,
        size: item.fileSize ?? 0,
        mtime: item.lastReadAt,
      },
      { cacheOnly: true, pinAfterCache: true }
    );
  };

  const clearLongPressTimer = () => {
    if (longPressTimerRef.current !== null) {
      window.clearTimeout(longPressTimerRef.current);
      longPressTimerRef.current = null;
    }
    longPressPointRef.current = null;
  };

  const cache = new CacheManager();
  const activeCloudProvider = activeCloudSourceId
    ? getConnectionStore().getBookSourceProvider(activeCloudSourceId) ?? null
    : null;

  return (
    <div
      class="library-stack"
      data-testid="library-view"
      onDragOver={(e) => {
        if (e.dataTransfer?.types?.includes('Files')) {
          e.preventDefault();
          setIsDragging(true);
        }
      }}
      onDragLeave={(e) => {
        if (e.currentTarget === e.target) {
          setIsDragging(false);
        }
      }}
      onDrop={(e) => {
        if (e.dataTransfer?.files?.length) {
          e.preventDefault();
          setIsDragging(false);
          void importLocalFiles(e.dataTransfer.files);
        }
      }}
    >
      <input
        ref={fileInputRef}
        type="file"
        multiple
        accept=".fb2,.epub,.zip,.fb2.zip"
        class="sr-only"
        data-testid="file-input"
        onChange={(e) => {
          const input = e.target as HTMLInputElement;
          if (input.files?.length) {
            void importLocalFiles(input.files);
            input.value = '';
          }
        }}
      />

      {isDragging && (
        <div class="library-drop-overlay" data-testid="book-dropzone">
          <div class="library-drop-overlay-card card">
            <strong>{t('library.dropOverlayHint')}</strong>
          </div>
        </div>
      )}

      {/* Slim Top Book Cache Bar */}
      <div class="slim-cache-bar card" data-testid="storage-quota">
        <div class="slim-cache-bar-info">
          {!hasBottomMenuButton && (
            <button
              type="button"
              class="nav-btn icon-only-btn"
              data-testid="library-menu-btn"
              aria-label={t('reader.menu')}
              title={t('reader.menu')}
              onClick={() => setDrawerOpen(true)}
            >
              <MenuIcon className="ui-icon" />
            </button>
          )}
          <span class="slim-cache-label">
            <strong>{t('library.storageQuota')}:</strong>{' '}
            <span data-testid="book-cache-size">{formatBytes(storageBreakdown.bookCacheBytes)}</span>
            <span class="muted slim-cache-avail">
              {' '}
              ({formatBytes(storageBreakdown.availableBytes)})
            </span>
          </span>
        </div>
        <button
          type="button"
          class="nav-btn slim-cache-clear-btn"
          data-testid="clear-unpinned-cache-btn"
          onClick={() => setShowClearConfirm(true)}
        >
          {t('library.clearShort')}
        </button>
      </div>

      {busyLabel && (
        <div class="status-banner" role="status" data-testid="parse-progress">
          {busyLabel}
        </div>
      )}

      {errorMsg && (
        <div class="error-banner" role="alert" data-testid="parse-error">
          {errorMsg}
        </div>
      )}

      {archiveChoice && (
        <section class="card" data-testid="archive-picker">
          <div class="library-header-row">
            <h2 style={{ margin: 0 }}>
              {t('library.archiveMultiTitle', { name: archiveChoice.archiveName })}
            </h2>
            <button type="button" class="nav-btn" onClick={() => setArchiveChoice(null)}>
              {t('library.cancelArchive')}
            </button>
          </div>
          <ul class="book-list">
            {archiveChoice.entries.map((entry) => (
              <li
                key={entry.entryIndex}
                class="book-row book-row-clickable"
                onClick={() => {
                  if (!busyLabel) void handlePickArchiveBook(entry);
                }}
              >
                <div class="book-row-info">
                  <div class="book-row-title">{entry.decodedPath}</div>
                  <div class="book-row-meta">
                    {entry.format.toUpperCase()} • {formatBytes(entry.uncompressedSize)}
                  </div>
                </div>
              </li>
            ))}
          </ul>
        </section>
      )}

      {activeCloudProvider ? (
        <CloudBrowserView
          sourceProvider={activeCloudProvider}
          syncEngine={getCloudSyncEngine()}
          cachedBooks={books}
          progressIndex={progressIndex}
          busy={busyLabel !== null}
          onBack={() => setActiveCloudSourceId(null)}
          onOpenCloudBook={(entry) => void openCloudEntry(activeCloudProvider, entry)}
          onCacheOrPinCloudBook={(entry, cachedMeta) => {
            if (cachedMeta) {
              void cache.setPinned(cachedMeta.pathHash, !cachedMeta.isPinned).then(refreshLibrary);
            } else {
              void openCloudEntry(activeCloudProvider, entry, {
                cacheOnly: true,
                pinAfterCache: true,
              });
            }
          }}
          onCatalogRefreshed={() => {
            void refreshLibrary();
          }}
        />
      ) : (
        <section class="card" data-testid="recent-books-section">
          <div class="library-header-row">
            <h1 style={{ margin: 0, fontSize: '1.25rem' }}>{t('library.recentTitle')}</h1>
          </div>

          {historyItems.length === 0 ? (
            <p class="muted" data-testid="library-empty-recent" style={{ marginBottom: 0 }}>
              {t('library.emptyRecent')}
            </p>
          ) : (
            <ul class="book-list" data-testid="cached-books-list">
              {historyItems.map((item) => {
                const dateText = formatShortDate(item.lastReadAt);
                return (
                  <li
                    key={item.key}
                    class="book-row book-row-clickable"
                    data-testid={
                      item.localBook ? `book-row-${item.localBook.pathHash}` : `book-row-${item.key}`
                    }
                    onClick={() => {
                      if (suppressNextClickRef.current) {
                        suppressNextClickRef.current = false;
                        return;
                      }
                      if (!busyLabel) {
                        void handleOpenHistoryItem(item);
                      }
                    }}
                    onContextMenu={(e) => {
                      e.preventDefault();
                      setContextItem(item);
                    }}
                    onTouchStart={(e) => {
                      if (e.touches.length !== 1) {
                        clearLongPressTimer();
                        return;
                      }
                      const t0 = e.touches[0]!;
                      longPressPointRef.current = { x: t0.clientX, y: t0.clientY };
                      longPressTimerRef.current = window.setTimeout(() => {
                        suppressNextClickRef.current = true;
                        setContextItem(item);
                        clearLongPressTimer();
                      }, 420);
                    }}
                    onTouchMove={(e) => {
                      if (!longPressPointRef.current || e.touches.length !== 1) {
                        clearLongPressTimer();
                        return;
                      }
                      const t0 = e.touches[0]!;
                      if (
                        Math.hypot(
                          t0.clientX - longPressPointRef.current.x,
                          t0.clientY - longPressPointRef.current.y
                        ) > 10
                      ) {
                        clearLongPressTimer();
                      }
                    }}
                    onTouchEnd={() => clearLongPressTimer()}
                    onTouchCancel={() => clearLongPressTimer()}
                  >
                    <BookCoverThumb book={item.localBook} format={item.format} />

                    <div class="book-row-info">
                      <div class="book-row-title">{item.title}</div>
                      <div class="book-row-meta">
                        {item.author || t('reader.authorUnknown')}
                      </div>
                      <div class="book-row-meta book-row-status-meta">
                        <span>{item.format.toUpperCase()}</span>
                        {item.fileSize ? (
                          <>
                            {' • '}
                            <span>{formatBytes(item.fileSize)}</span>
                          </>
                        ) : null}
                        {dateText && (
                          <>
                            {' • '}
                            <span>{t('library.lastReadAt', { date: dateText })}</span>
                          </>
                        )}
                        {' • '}
                        <strong>{t('library.percentComplete', { percent: item.percent })}</strong>
                        {' • '}
                        {item.isCached ? (
                          <span
                            class={item.isPinned ? 'badge-pinned' : 'badge-cached-green'}
                            data-testid="book-status-cached"
                          >
                            {item.isPinned ? t('library.pinned') : t('library.cached')}
                          </span>
                        ) : (
                          <span
                            class="badge-cloud-source"
                            title={t('library.sourceCloudBadge')}
                            data-testid="book-status-cloud"
                          >
                            {item.providerType === 'dropbox' ? (
                              <DropboxIcon className="cloud-source-icon" />
                            ) : (
                              <CloudIcon className="cloud-source-icon" />
                            )}
                          </span>
                        )}
                      </div>
                    </div>

                    <div
                      class="book-row-compact-actions"
                      onClick={(e) => e.stopPropagation()}
                      onTouchStart={(e) => e.stopPropagation()}
                    >
                      <button
                        type="button"
                        class={`nav-btn icon-only-btn ${item.isPinned ? 'pin-icon-btn-active' : ''}`}
                        data-testid={
                          item.localBook ? `pin-btn-${item.localBook.pathHash}` : `pin-btn-${item.key}`
                        }
                        aria-label={item.isPinned ? t('library.unpin') : t('library.pin')}
                        title={item.isPinned ? t('library.unpin') : t('library.pin')}
                        aria-pressed={item.isPinned}
                        onClick={() => void handleTogglePinHistoryItem(item)}
                      >
                        <PinIcon pinned={item.isPinned} className="ui-icon" />
                      </button>

                      <button
                        type="button"
                        class="nav-btn icon-only-btn"
                        data-testid={
                          item.localBook
                            ? `context-btn-${item.localBook.pathHash}`
                            : `context-btn-${item.key}`
                        }
                        aria-label={t('library.bookActionsMenu')}
                        title={t('library.bookActionsMenu')}
                        onClick={() => setContextItem(item)}
                      >
                        <MoreVerticalIcon className="ui-icon" />
                      </button>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </section>
      )}

      {showClearConfirm && (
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
          onCancel={() => setShowClearConfirm(false)}
          onConfirm={async () => {
            setShowClearConfirm(false);
            if (storageBreakdown.unpinnedBookCount > 0) {
              await cache.clearUnpinned();
              await refreshLibrary();
            }
          }}
        />
      )}

      {contextItem && (
        <BookContextMenu
          title={contextItem.title}
          author={contextItem.author}
          isCached={contextItem.isCached}
          onBookProperties={() => {
            if (contextItem.localBook) {
              setPropertiesBook(contextItem.localBook);
              return;
            }
            setPropertiesBook({
              pathHash: contextItem.key,
              relativePath: contextItem.sourceUri ?? contextItem.relativePath ?? contextItem.fileName,
              fileName: contextItem.fileName,
              format: contextItem.format,
              title: contextItem.title,
              authors: contextItem.author ? [contextItem.author] : [],
              genres: [],
              chapterCount: 0,
              totalChars: 0,
              fileSize: contextItem.fileSize ?? 0,
              isPinned: false,
              lastOpenedAt: contextItem.lastReadAt,
              addedAt: contextItem.lastReadAt,
              toc: [],
            });
          }}
          onRemoveFromCache={async () => {
            if (contextItem.localBook) {
              await cache.evictBook(contextItem.localBook.pathHash);
              await refreshLibrary();
            }
          }}
          onRemoveFromHistory={async () => {
            if (contextItem.localBook) {
              await cache.removeFromHistory(contextItem.localBook.pathHash);
            }
            const syncEngine = getCloudSyncEngine();
            if (syncEngine) {
              await syncEngine.removeBookFromHistory({
                bookId: contextItem.bookId,
                sourceUri: contextItem.sourceUri,
                pathSuffix: contextItem.relativePath,
              });
            }
            await refreshLibrary();
          }}
          onClose={() => setContextItem(null)}
        />
      )}

      {propertiesBook && (
        <BookPropertiesModal
          book={propertiesBook}
          onTogglePin={async () => {
            const existsLocally = books.some((b) => b.pathHash === propertiesBook.pathHash);
            if (!existsLocally) return;
            const updated = await cache.setPinned(
              propertiesBook.pathHash,
              !propertiesBook.isPinned
            );
            if (updated) {
              setPropertiesBook(updated);
              await refreshLibrary();
            }
          }}
          onClose={() => setPropertiesBook(null)}
        />
      )}

      <LibrarySideDrawer
        open={drawerOpen}
        zipCodepage={zipCodepage}
        devBooks={devBooks}
        busy={busyLabel !== null}
        syncing={isSyncingDrawer}
        onChangeZipCodepage={(nextCp) => {
          setZipCodepage(nextCp);
          saveZipCodepage(nextCp);
        }}
        onTriggerLocalFilePicker={() => fileInputRef.current?.click()}
        onOpenCloudSource={(sourceId) => setActiveCloudSourceId(sourceId)}
        onOpenCloudConnections={() => setConnectionsOpen(true)}
        onImportDevBook={(entry) => void importDevTestBook(entry)}
        onSyncNow={() => {
          void handleManualLibrarySync();
        }}
        onClose={() => setDrawerOpen(false)}
      />

      <CloudConnectionsModal
        open={connectionsOpen}
        onClose={() => {
          setConnectionsOpen(false);
          void refreshLibrary();
        }}
      />

      {toastMsg && (
        <div class="reader-toast" role="status" data-testid="library-toast">
          {toastMsg}
        </div>
      )}
    </div>
  );
}
