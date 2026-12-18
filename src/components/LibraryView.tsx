import { Fragment, type ComponentChildren } from 'preact';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import {
  CloudIcon,
  DropboxIcon,
  LocalFileIcon,
  MenuIcon,
  MoreVerticalIcon,
  WebDavServerIcon,
} from '@/components/icons';
import { lazyView } from '@/components/lazyView';
import { BookContextMenu } from '@/components/library/BookContextMenu';
import { CachedBooksView } from '@/components/library/CachedBooksView';
import { type DevTestBookItem, LibrarySideDrawer } from '@/components/library/LibrarySideDrawer';
import { BookPropertiesModal } from '@/components/reader/BookPropertiesModal';
import { useI18n } from '@/i18n';
import type { IngestResult, ParseProgress, ZipBookEntry } from '@/parsers';
import {
  linkImportedLocalBook,
  loadSavedZipCodepage,
  saveZipCodepage,
} from '@/parsers/localImportHelper';
import { BookParseError } from '@/parsers/bookParseError';
import { importArchiveEntryFromOpfs, importBookStream } from '@/parsers/parserClient';
import {
  formatCloudHashRoute,
  navigateTo,
  parseCloudHashRoute,
  parseHashRoute,
} from '@/router/hashRouter';
import { useOverlayBackHandler } from '@/router/overlayHistory';
import {
  CacheManager,
  CloudStorageError,
  deleteCoverThumbnailForBook,
  ensureCoverThumbnailFromBlob,
  formatCloudError,
  getAsset,
  getConnectionStore,
  getCoverThumbnail,
  getPersistedProgressIndex,
  listBooks,
  listBookStates,
  parseSourceUri,
  resolveCloudHistorySource,
  resolveCloudSourcePathKey,
  resolveCanonicalBookThumbnailId,
  type StorageBreakdown,
  stripLocalCloudCachePrefix,
  subscribeCoverThumbnailsUpdated,
  useCloudConnections,
} from '@/storage';
import type { BookSourceProvider, CloudFileEntry } from '@/storage/providers';
import { createHistoryAccountResolver, historyArchiveMember } from '@/sync/historySource';
import { isNewerBookEdition } from '@/sync/localHistory';
import {
  DownloadInterruptedError,
  getCloudSyncEngine,
  hasRemoteBookVersionChanged,
  matchBookIdentity,
  normalizePathSuffix,
  openOrCacheCloudBook,
  type ProgressIndexEntry,
  removeLocalProgressIndexEntries,
  subscribeSyncEngineConfigured,
  subscribeSyncUpdated,
} from '@/sync';
import type { BookMetadata, BookStateRecord, ZipCodepage } from '@/types/book';
import { formatBytes, formatShortDate } from '@/utils/formatBytes';

const LazyCloudBrowserView = lazyView(
  () => import('@/components/library/CloudBrowserView').then((m) => m.CloudBrowserView),
  () => (
    <section class="card" role="status" style={{ padding: '1rem', opacity: 0.7 }}>
      Loading…
    </section>
  )
);

const LazyCloudConnectionsModal = lazyView(() =>
  import('@/components/library/CloudConnectionsModal').then((m) => m.CloudConnectionsModal)
);

function inferFormatFromName(fileName: string, explicitFormat?: string): string {
  const explicit = explicitFormat?.trim().toLowerCase();
  if (explicit === 'djv' || (!explicit && /\.djv$/i.test(fileName))) return 'djvu';
  if (explicit) return explicit;
  const lower = fileName.toLowerCase();
  if (lower.endsWith('.fb2.zip') || lower.endsWith('.fb2')) return 'fb2';
  if (lower.endsWith('.epub')) return 'epub';
  const extMatch = /\.([a-z0-9]{1,8})$/i.exec(lower);
  if (extMatch?.[1]) return extMatch[1].toLowerCase();
  return 'file';
}

function isSupportedReaderFormat(format: string): boolean {
  const lower = format.trim().toLowerCase();
  return ['fb2', 'epub', 'txt', 'docx', 'doc', 'rtf', 'pdf', 'djvu'].includes(lower);
}

export { formatShortDate };

function readCachedPath(): string | null {
  if (typeof window === 'undefined' || !window.location.hash.startsWith('#/library/cache'))
    return null;
  const route = parseHashRoute(window.location.hash);
  return route.name === 'library' ? (route.cachedPath ?? null) : null;
}

const libraryScrollPositions = new Map<string | null, number>();
function rememberLibraryScroll(path: string | null) {
  libraryScrollPositions.delete(path);
  libraryScrollPositions.set(path, window.scrollY);
  if (libraryScrollPositions.size > 32)
    libraryScrollPositions.delete(libraryScrollPositions.keys().next().value!);
}

interface UnifiedHistoryItem {
  copies?: UnifiedHistoryItem[];
  key: string;
  title: string;
  author?: string;
  format: string;
  fileSize?: number;
  percent: number;
  lastReadAt: number;
  isCached: boolean;
  isPinned: boolean;
  localBook?: BookMetadata;
  contentHash?: string;
  syncedContentHash?: string;
  bookId?: string;
  sourceId?: string;
  sourceUri?: string;
  archiveInnerPath?: string;
  relativePath?: string;
  fileName: string;
  providerType?: string;
}

function historyBookId(item: UnifiedHistoryItem): string | undefined {
  const book = item.localBook;
  return (
    item.bookId ??
    book?.syncBookId ??
    (book ? `bk_${(book.contentHash || book.pathHash).slice(0, 24)}` : undefined)
  );
}

function isLocalOriginItem(
  item: Pick<UnifiedHistoryItem, 'providerType' | 'sourceId' | 'sourceUri'>
): boolean {
  if (item.sourceId) return false;
  if (item.providerType) return item.providerType === 'local';
  if (item.sourceUri) {
    const parsed = parseSourceUri(item.sourceUri);
    return parsed ? parsed.providerType === 'local' : false;
  }
  return true;
}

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

function formatBookLookupHint(item: Pick<UnifiedHistoryItem, 'title' | 'fileName'>): string {
  const title = item.title?.trim();
  const fileName = item.fileName?.trim();
  if (title && fileName && title.toLowerCase() !== fileName.toLowerCase()) {
    return `${title} (${fileName})`;
  }
  return title || fileName;
}

function UncachedBookPromptModal({
  item,
  sources,
  onOpenFromDevice,
  onOpenFromCloudSource,
  onCancel,
}: {
  item: UnifiedHistoryItem;
  sources: BookSourceProvider[];
  onOpenFromDevice: () => void;
  onOpenFromCloudSource: (sourceId: string) => void;
  onCancel: () => void;
}) {
  const { t } = useI18n();
  const [showSources, setShowSources] = useState(false);
  useOverlayBackHandler(true, onCancel);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onCancel();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [onCancel]);

  return (
    <div
      class="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={t('library.uncachedBookTitle')}
      data-testid="uncached-book-prompt-modal"
      onClick={(e) => {
        if (e.target === e.currentTarget) onCancel();
      }}
    >
      <div class="modal-dialog card confirm-modal-dialog">
        <div class="modal-header-row">
          <strong>{t('library.uncachedBookTitle')}</strong>
          <button type="button" class="nav-btn" aria-label={t('common.close')} onClick={onCancel}>
            ×
          </button>
        </div>
        <p class="confirm-dialog-message">
          {t('library.uncachedBookBody', {
            title: item.title,
            fileName: item.fileName,
            percent: item.percent,
          })}
        </p>
        <div
          class="confirm-dialog-actions"
          style={{ marginTop: '12px', flexWrap: 'wrap', gap: '8px' }}
        >
          <button type="button" class="nav-btn" onClick={onCancel}>
            {t('common.cancel')}
          </button>
          <button
            type="button"
            class="nav-btn"
            data-testid="uncached-open-cloud-btn"
            onClick={() => {
              if (sources.length === 1) {
                onOpenFromCloudSource(sources[0]!.sourceId);
              } else {
                setShowSources((v) => !v);
              }
            }}
          >
            {t('library.openFromCloud')}
          </button>
          <button
            type="button"
            class="primary-btn"
            data-testid="uncached-open-device-btn"
            onClick={onOpenFromDevice}
          >
            {t('library.openFromDevice')}
          </button>
        </div>
        {showSources && sources.length > 1 && (
          <div
            class="drawer-nested-list"
            data-testid="uncached-cloud-source-list"
            style={{ marginTop: '10px' }}
          >
            <div class="muted" style={{ fontSize: '0.78rem', marginBottom: '4px' }}>
              {t('library.openFromCloudChooseSource')}
            </div>
            {sources.map((src) => (
              <button
                key={src.sourceId}
                type="button"
                class="nav-btn drawer-action-btn"
                data-testid={`uncached-pick-source-${src.sourceId}`}
                onClick={() => onOpenFromCloudSource(src.sourceId)}
              >
                {src.providerType === 'dropbox' ? (
                  <DropboxIcon className="ui-icon" />
                ) : src.providerType === 'webdav' ? (
                  <WebDavServerIcon className="ui-icon" />
                ) : (
                  <CloudIcon className="ui-icon" />
                )}
                <span>{src.displayName}</span>
              </button>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

function BookCoverThumb({
  book,
  bookId,
  format,
  thumbRev = 0,
}: {
  book?: BookMetadata;
  bookId?: string;
  format: string;
  thumbRev?: number;
}) {
  const [url, setUrl] = useState<string | null>(null);
  const resolvedBookId = bookId?.trim() || (book ? resolveCanonicalBookThumbnailId(book) : '');

  useEffect(() => {
    let active = true;
    let objectUrl: string | null = null;

    const loadCover = async () => {
      if (resolvedBookId) {
        const thumb = await getCoverThumbnail(resolvedBookId).catch(() => undefined);
        if (!active) return;
        if (thumb?.blob) {
          objectUrl = URL.createObjectURL(thumb.blob);
          setUrl(objectUrl);
          return;
        }
      }
      if (book?.coverAssetId) {
        const asset = await getAsset(book.pathHash, book.coverAssetId).catch(() => undefined);
        if (!active) return;
        if (asset?.blob) {
          objectUrl = URL.createObjectURL(asset.blob);
          setUrl(objectUrl);
          // Lazily backfill persistent lossy thumbnail for books cached prior to 0.29.0.
          void ensureCoverThumbnailFromBlob(resolvedBookId, asset.blob).catch(() => null);
          return;
        }
      }
      if (active) {
        setUrl(null);
      }
    };

    void loadCover();
    return () => {
      active = false;
      if (objectUrl) {
        URL.revokeObjectURL(objectUrl);
      }
    };
  }, [book?.pathHash, book?.coverAssetId, resolvedBookId, thumbRev]);

  if (!url) {
    return (
      <div class="book-cover-placeholder" aria-hidden="true">
        {(book?.format ?? format ?? 'fb2').toUpperCase()}
      </div>
    );
  }

  return <img src={url} alt="" class="book-cover-img" loading="lazy" decoding="async" />;
}

const RECENT_RENDER_BATCH_SIZE = 40;

type OpenIntent = { signal: AbortSignal; current: () => boolean };
type LocalMatch = { item: UnifiedHistoryItem; pinAfterImport?: boolean };

async function probeCloudMetadata(provider: BookSourceProvider, path: string) {
  let timeout: number | undefined;
  try {
    return await Promise.race([
      provider.getFileMeta(path),
      new Promise<null>((resolve) => {
        timeout = window.setTimeout(() => resolve(null), 2500);
      }),
    ]);
  } catch {
    // Metadata is optional: use the cached copy or the known history path.
    return null;
  } finally {
    window.clearTimeout(timeout);
  }
}

export interface LibraryViewProps {
  /** Incremented by parent App bottom-bar Menu button to toggle the Library Side Drawer */
  openMenuSeq?: number;
  /** True when rendered inside App shell that already renders bottom-bar Menu button */
  hasBottomMenuButton?: boolean;
  /** Publishes the one-step exit while an active cloud source is shown. */
  onCloudExitChange?: (exit: (() => void) | null) => void;
  children?: ComponentChildren;
}

export function LibraryView({
  openMenuSeq = 0,
  hasBottomMenuButton = false,
  onCloudExitChange,
}: LibraryViewProps) {
  const { t } = useI18n();
  const [connState] = useCloudConnections();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const longPressTimerRef = useRef<number | null>(null);
  const longPressPointRef = useRef<{ x: number; y: number } | null>(null);
  const suppressNextClickRef = useRef(false);
  const prevMenuSeqRef = useRef(openMenuSeq);
  const refreshSeqRef = useRef(0);

  const [books, setBooks] = useState<BookMetadata[]>([]);
  const [booksLoaded, setBooksLoaded] = useState(false);
  const [cachedPath, setCachedPath] = useState(readCachedPath);
  const [cachedPropertiesHash, setCachedPropertiesHash] = useState<string | null>(null);
  const lastRestoredPath = useRef<string | null | undefined>(undefined);
  const cachedProperties = books.find((book) => book.pathHash === cachedPropertiesHash);
  const restoreLibraryScroll = useCallback(() => {
    if (lastRestoredPath.current === cachedPath) return;
    lastRestoredPath.current = cachedPath;
    const offset = libraryScrollPositions.get(cachedPath);
    if (offset !== undefined) window.scrollTo(0, offset);
  }, [cachedPath]);
  useEffect(() => {
    if (cachedPath === null && booksLoaded) restoreLibraryScroll();
  }, [cachedPath, booksLoaded, restoreLibraryScroll]);
  const [historyItems, setHistoryItems] = useState<UnifiedHistoryItem[]>([]);
  const [visibleCount, setVisibleCount] = useState(RECENT_RENDER_BATCH_SIZE);
  const loadMoreSentinelRef = useRef<HTMLDivElement>(null);
  const [progressIndex, setProgressIndex] = useState<ProgressIndexEntry[]>([]);
  const [thumbRev, setThumbRev] = useState(0);
  const [storageBreakdown, setStorageBreakdown] = useState<StorageBreakdown | null>(null);

  useEffect(() => {
    return subscribeCoverThumbnailsUpdated(() => {
      setThumbRev((r) => r + 1);
    });
  }, []);

  const [drawerOpen, setDrawerOpen] = useState(false);
  const [connectionsOpen, setConnectionsOpen] = useState(false);
  const [activeCloudSourceId, setActiveCloudSourceId] = useState<string | null>(() => {
    if (typeof window === 'undefined') return null;
    const parsed = parseCloudHashRoute(window.location.hash);
    return parsed?.sourceId ?? null;
  });
  const [cloudLookupHint, setCloudLookupHint] = useState<string | null>(null);
  const [showClearConfirm, setShowClearConfirm] = useState(false);
  const [contextItem, setContextItem] = useState<UnifiedHistoryItem | null>(null);
  const [bookRemoval, setBookRemoval] = useState<{
    item: UnifiedHistoryItem;
    action: 'cache' | 'history';
  } | null>(null);
  const bookRemovalInProgress = useRef(false);
  const [propertiesKey, setPropertiesKey] = useState<string | null>(null);
  const propertiesItem = propertiesKey
    ? historyItems.find((item) => item.key === propertiesKey)
    : undefined;
  const [uncachedPromptState, setUncachedPromptState] = useState<{
    item: UnifiedHistoryItem;
    sources: BookSourceProvider[];
    pinAfterImport?: boolean;
  } | null>(null);
  const pickerRef = useRef<{ intent: OpenIntent; match: LocalMatch | null } | null>(null);

  const [devBooks, setDevBooks] = useState<DevTestBookItem[]>([]);
  const [zipCodepage, setZipCodepage] = useState<ZipCodepage>(() => loadSavedZipCodepage());
  const [busyLabel, setBusyLabel] = useState<string | null>(null);
  const [partialRefreshNonce, setPartialRefreshNonce] = useState(0);
  const activeOpen = useRef<{ controller: AbortController; hash: string } | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [isSyncingDrawer, setIsSyncingDrawer] = useState(false);
  const [toastMsg, setToastMsg] = useState<string | null>(null);
  const toastTimerRef = useRef<number | null>(null);
  const [archiveChoice, setArchiveChoice] = useState<{
    opfsKey: string;
    archivePath: string;
    archiveName: string;
    entries: ZipBookEntry[];
    cacheOnly?: boolean;
    pinAfterCache?: boolean;
    linkSource?: (member: BookMetadata) => Promise<BookMetadata>;
  } | null>(null);

  const resetOpen = useCallback((keepArchive: boolean) => {
    activeOpen.current?.controller.abort();
    activeOpen.current = null;
    pickerRef.current = null;
    setBusyLabel(null);
    setUncachedPromptState(null);
    if (!keepArchive) setArchiveChoice(null);
  }, []);
  const cancelOpen = useCallback(() => resetOpen(false), [resetOpen]);

  const beginOpen = (keepArchive = false): OpenIntent => {
    resetOpen(keepArchive);
    const controller = new AbortController();
    const hash = window.location.hash;
    activeOpen.current = { controller, hash };
    setErrorMsg(null);
    return {
      signal: controller.signal,
      // location.hash changes before hashchange is dispatched or the view unmounts.
      current: () => !controller.signal.aborted && window.location.hash === hash,
    };
  };

  const pickLocalFile = (intent: OpenIntent, match: LocalMatch | null = null) => {
    pickerRef.current = { intent, match };
    fileInputRef.current?.click();
  };

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const syncCloudFromHash = () => {
      if (activeOpen.current && activeOpen.current.hash !== window.location.hash) cancelOpen();
      setCachedPath(readCachedPath());
      const parsed = parseCloudHashRoute(window.location.hash);
      if (parsed) {
        setActiveCloudSourceId(parsed.sourceId);
      } else {
        setActiveCloudSourceId(null);
      }
    };
    window.addEventListener('popstate', syncCloudFromHash);
    window.addEventListener('hashchange', syncCloudFromHash);
    return () => {
      activeOpen.current?.controller.abort();
      window.removeEventListener('popstate', syncCloudFromHash);
      window.removeEventListener('hashchange', syncCloudFromHash);
    };
  }, [cancelOpen]);

  const openCloudBrowserForSource = useCallback(
    (sourceId: string, cloudPath = '') => {
      cancelOpen();
      if (typeof window !== 'undefined' && typeof window.history?.pushState === 'function') {
        const targetHash = formatCloudHashRoute(sourceId, cloudPath);
        if (window.location.hash !== targetHash) {
          const prevState =
            window.history.state && typeof window.history.state === 'object'
              ? (window.history.state as Record<string, unknown>)
              : {};
          window.history.pushState(
            { ...prevState, folioCloudSourceId: sourceId, folioCloudPath: cloudPath },
            '',
            targetHash
          );
        }
      }
      setActiveCloudSourceId(sourceId);
    },
    [cancelOpen]
  );

  const closeCloudBrowser = useCallback(() => {
    cancelOpen();
    setActiveCloudSourceId(null);
    setCachedPath(null);
    setCloudLookupHint(null);
    if (typeof window !== 'undefined' && typeof window.history?.pushState === 'function') {
      if (parseCloudHashRoute(window.location.hash)) {
        const prevState =
          window.history.state && typeof window.history.state === 'object'
            ? (window.history.state as Record<string, unknown>)
            : {};
        window.history.pushState({ ...prevState, folioCloudSourceId: null }, '', '#/library');
      }
    }
  }, [cancelOpen]);

  const navigateCachedLibrary = (path: string | null) => {
    if (path === cachedPath) return;
    rememberLibraryScroll(cachedPath);
    cancelOpen();
    navigateTo({ name: 'library', cachedPath: path ?? undefined });
    setCachedPath(path);
  };

  useEffect(() => {
    if (openMenuSeq !== prevMenuSeqRef.current) {
      prevMenuSeqRef.current = openMenuSeq;
      cancelOpen();
      setDrawerOpen((v) => !v);
    }
  }, [openMenuSeq, cancelOpen]);

  const refreshLibrary = useCallback(async () => {
    const seq = ++refreshSeqRef.current;
    const cacheMgr = new CacheManager();
    const syncEngine = getCloudSyncEngine();
    const [cachedList, statesList, idxList] = await Promise.all([
      listBooks(),
      listBookStates(),
      syncEngine ? syncEngine.getCachedOrLoadProgressIndex() : getPersistedProgressIndex(),
    ]);
    if (seq !== refreshSeqRef.current) return;

    setBooks(cachedList);
    setBooksLoaded(true);
    setProgressIndex(idxList);

    const stateByHash = new Map<string, BookStateRecord>(statesList.map((s) => [s.pathHash, s]));

    const resolveAccount = createHistoryAccountResolver(
      [...cachedList, ...idxList],
      getConnectionStore().getBookSourceProviders()
    );
    const canonicalHistoryKey = (item: UnifiedHistoryItem): string | undefined => {
      if (!item.providerType || item.providerType === 'local') return;
      const account = resolveAccount(item.sourceUri) ?? item.sourceId;
      const uri = item.sourceUri ? parseSourceUri(item.sourceUri) : null;
      const path = uri?.relativePath ?? item.relativePath;
      if (!account || !path) return;
      const outer = stripLocalCloudCachePrefix(path).split('::')[0];
      return JSON.stringify([item.providerType, account, outer, item.archiveInnerPath]);
    };
    const indexByMember = new Map<string | undefined, ProgressIndexEntry[]>();
    for (const entry of idxList) {
      const member = historyArchiveMember(entry);
      const entries = indexByMember.get(member) ?? [];
      entries.push(entry);
      indexByMember.set(member, entries);
    }
    const matchedIndexEntries = new Set<ProgressIndexEntry>();
    const merged: UnifiedHistoryItem[] = [];

    for (const book of cachedList) {
      const localState = stateByHash.get(book.pathHash);
      const member = historyArchiveMember(book);
      const bookUri = book.sourceUri ? parseSourceUri(book.sourceUri) : null;
      const account = resolveAccount(book.sourceUri);
      const candidateEntries = indexByMember.get(member) ?? [];
      const bookHash = book.contentHash?.trim().toLowerCase();
      const matched =
        candidateEntries.length > 0
          ? matchBookIdentity(
              bookUri?.providerType === 'webdav' && account
                ? candidateEntries.filter((entry) => {
                    if (bookHash && entry.contentHash.trim().toLowerCase() === bookHash)
                      return true;
                    const otherUri = entry.sourceUri ? parseSourceUri(entry.sourceUri) : null;
                    return (
                      otherUri?.providerType !== 'webdav' ||
                      account === resolveAccount(entry.sourceUri)
                    );
                  })
                : candidateEntries,
              {
                contentHash: book.contentHash,
                providerHash: book.providerHash,
                providerHashKey: book.sourceId,
                pathOrUri: member ? book.relativePath : (book.sourceUri ?? book.relativePath),
                fileName: book.fileName,
                title: book.title,
                author: book.authors[0],
              }
            )
          : null;
      const syncedEntry = matched?.entry;
      if (book.cachedWithoutReading && !syncedEntry && !localState) continue;
      if (syncedEntry) {
        matchedIndexEntries.add(syncedEntry);
      }

      const localPct = localState?.percent ?? 0;
      const localUpdated = localState?.updatedAt ?? 0;
      const remotePct = syncedEntry?.p ?? 0;
      const remoteUpdated = syncedEntry?.t ?? 0;
      const useRemoteMeta = remoteUpdated > localUpdated;

      const parsedUri = book.sourceUri ? parseSourceUri(book.sourceUri) : null;
      const resolvedProviderType =
        parsedUri?.providerType ??
        (book.sourceId
          ? book.sourceId.split(':')[0]
          : syncedEntry?.sourceUri
            ? parseSourceUri(syncedEntry.sourceUri)?.providerType
            : undefined) ??
        'local';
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
        contentHash: book.contentHash || syncedEntry?.contentHash || undefined,
        syncedContentHash: syncedEntry?.contentHash || undefined,
        bookId: book.syncBookId ?? syncedEntry?.bookId,
        sourceId: book.sourceId,
        sourceUri: book.sourceUri ?? syncedEntry?.sourceUri,
        archiveInnerPath: member,
        relativePath: book.relativePath,
        fileName: book.fileName,
        providerType: resolvedProviderType,
      });
    }

    // Merge cloud-only / uncached history entries directly from progress-index.json.gz
    const cloudHistory: UnifiedHistoryItem[] = [];
    for (const idx of idxList) {
      if (matchedIndexEntries.has(idx)) continue;
      const parsedUri = idx.sourceUri ? parseSourceUri(idx.sourceUri) : null;
      const member = historyArchiveMember(idx);
      const rawRelPath = parsedUri
        ? stripLocalCloudCachePrefix(parsedUri.relativePath)
        : idx.pathSuffix
          ? stripLocalCloudCachePrefix(idx.pathSuffix)
          : undefined;
      const cleanRelPath =
        member && rawRelPath ? `${rawRelPath.split('::')[0]}::${member}` : rawRelPath;
      const displayFileName = (member ?? cleanRelPath)?.split('/').pop()?.trim() || idx.fileName;
      cloudHistory.push({
        key: `cloud:${idx.bookId}${member ? `::${member}` : ''}`,
        title: idx.title || displayFileName,
        author: idx.author,
        format: inferFormatFromName(displayFileName, idx.format),
        fileSize: idx.fileSize,
        percent: Math.round(idx.p * 10) / 10,
        lastReadAt: idx.t,
        isCached: false,
        isPinned: false,
        contentHash: idx.contentHash || undefined,
        syncedContentHash: idx.contentHash || undefined,
        bookId: idx.bookId,
        sourceId: idx.sourceId,
        sourceUri: idx.sourceUri,
        archiveInnerPath: member,
        relativePath: cleanRelPath,
        fileName: displayFileName,
        providerType:
          parsedUri?.providerType ??
          (idx.sourceId ? idx.sourceId.split(':')[0] : undefined) ??
          (idx.providerHashes && Object.keys(idx.providerHashes).length > 0
            ? Object.keys(idx.providerHashes)[0]
            : 'local'),
      });
    }

    const combined = [...merged, ...cloudHistory].sort((a, b) => b.lastReadAt - a.lastReadAt);
    // The same book opened from two sources (e.g. WebDAV + OneDrive), or cached
    // again after an edition/source-identity change, can leave two rows. Merge
    // rows sharing a contentHash, a bookId, or the canonical cloud path into a
    // single row: the newest row wins (including its source icon), while
    // cached/pinned flags and a local cached copy are kept from any duplicate.
    const parent = combined.map((_, i) => i);
    const findRoot = (x: number): number => {
      let root = x;
      while (parent[root] !== root) root = parent[root]!;
      while (parent[x] !== root) {
        const next = parent[x]!;
        parent[x] = root;
        x = next;
      }
      return root;
    };
    const keyOwner = new Map<string, number>();
    combined.forEach((item, idx) => {
      const keys: string[] = [];
      const hash = item.contentHash?.trim().toLowerCase();
      // Older FB2/EPUB entries can carry the hash of the entire ZIP and
      // even the same sync ID. Neither identifies a particular member.
      if (hash) keys.push(JSON.stringify(['hash', hash, item.archiveInnerPath]));
      const account = item.providerType === 'webdav' ? resolveAccount(item.sourceUri) : undefined;
      if (item.bookId)
        keys.push(JSON.stringify(['id', item.bookId, item.archiveInnerPath, account]));
      const canonical = canonicalHistoryKey(item);
      if (canonical) keys.push(`p:${canonical}`);
      for (const key of keys) {
        const owner = keyOwner.get(key);
        if (owner === undefined) {
          keyOwner.set(key, idx);
        } else {
          const a = findRoot(owner);
          const b = findRoot(idx);
          if (a !== b) parent[b] = a;
        }
      }
    });
    const copiesByRoot = new Map<number, UnifiedHistoryItem[]>();
    combined.forEach((item, idx) => {
      const root = findRoot(idx);
      const copies = copiesByRoot.get(root);
      if (copies) copies.push(item);
      else copiesByRoot.set(root, [item]);
    });
    const deduped: UnifiedHistoryItem[] = [];
    for (const copies of copiesByRoot.values()) {
      const recent = copies[0]!;
      if (copies.length === 1) {
        deduped.push(recent);
        continue;
      }
      const targetHash = copies
        .find((copy) => copy.syncedContentHash)
        ?.syncedContentHash?.trim()
        .toLowerCase();
      const cached = copies.filter((copy) => copy.localBook);
      let edition =
        cached.find(
          (copy) => targetHash && copy.contentHash?.trim().toLowerCase() === targetHash
        ) ??
        cached[0] ??
        recent;
      const editionPath = canonicalHistoryKey(edition);
      // When both editions have their own synced entry, its hash alone says
      // nothing about which file is newer. Check file metadata and the text
      // around the saved position only for cached copies of the same path.
      for (const candidate of cached) {
        if (
          !editionPath ||
          canonicalHistoryKey(candidate) !== editionPath ||
          !edition.localBook ||
          !candidate.localBook ||
          edition.contentHash === candidate.contentHash
        )
          continue;
        const state = stateByHash.get(edition.localBook.pathHash);
        if (
          await isNewerBookEdition(edition.localBook, candidate.localBook, state).catch(() => false)
        ) {
          edition = candidate;
        }
      }
      deduped.push({
        ...recent,
        copies,
        isPinned: copies.some((copy) => copy.isPinned),
        isCached: cached.length > 0,
        contentHash: edition.contentHash,
        fileSize: edition.fileSize ?? recent.fileSize,
        localBook: edition.localBook,
      });
    }
    if (seq !== refreshSeqRef.current) return;
    setHistoryItems(deduped);
    void cacheMgr
      .getStorageBreakdown()
      .then((breakdown) => {
        if (seq === refreshSeqRef.current) setStorageBreakdown(breakdown);
      })
      .catch(() => {
        /* Quota estimates are best effort and do not gate history. */
      });
  }, []);

  useEffect(() => {
    let cancelled = false;
    void refreshLibrary();
    if (__DEV_TEST_BOOKS__) {
      void (async () => {
        try {
          const res = await fetch('./__dev-test-books/manifest.json');
          if (!res.ok) return;
          const data = (await res.json()) as { files?: DevTestBookItem[] };
          if (!cancelled && Array.isArray(data.files)) {
            setDevBooks(data.files);
          }
        } catch {
          // Dev endpoint serves local test books only; it is absent when missing.
        }
      })();
    }

    const triggerAutoSync = (engine: NonNullable<ReturnType<typeof getCloudSyncEngine>>) => {
      void getConnectionStore()
        .waitForHydration()
        .then(() => {
          if (cancelled) return;
          return engine.syncIfStale(20_000);
        })
        .then((res) => {
          if (!cancelled && res?.outcome === 'synced') {
            void refreshLibrary();
          }
        });
    };

    const unsubGlobalSync = subscribeSyncUpdated(() => {
      if (!cancelled) {
        void refreshLibrary();
      }
    });

    const existingEngine = getCloudSyncEngine();
    let unsubEngineReady: (() => void) | undefined;
    if (existingEngine) {
      triggerAutoSync(existingEngine);
    } else {
      unsubEngineReady = subscribeSyncEngineConfigured((engine) => {
        triggerAutoSync(engine);
      });
    }

    return () => {
      cancelled = true;
      // oxlint-disable-next-line react-hooks/exhaustive-deps -- Invalidate the latest request, including ones started after mount.
      ++refreshSeqRef.current;
      unsubGlobalSync();
      unsubEngineReady?.();
    };
  }, [refreshLibrary]);

  const parseError = (err: unknown) =>
    t('library.parseError', {
      message: err instanceof Error ? err.message : String(err),
    });

  const parsingProgress = (intent: OpenIntent, name: string) => (prog: ParseProgress) => {
    if (intent.current())
      setBusyLabel(t('library.parsingProgress', { name, percent: prog.percent }));
  };

  const handleIngestResult = async (
    intent: OpenIntent,
    result: IngestResult,
    autoOpen: boolean,
    promptMatch: LocalMatch | null = null
  ) => {
    if (!intent.current()) return;
    if (result.kind === 'archive-directory') {
      setArchiveChoice({
        opfsKey: result.opfsKey,
        archivePath: result.archivePath,
        archiveName: result.archiveName,
        entries: result.entries,
      });
      return;
    }
    const linkedMeta = await linkImportedLocalBook(result.metadata, promptMatch);
    if (!intent.current()) return;
    await refreshLibrary();
    if (intent.current() && autoOpen && !promptMatch?.pinAfterImport) {
      navigateTo({ name: 'reader', pathHash: linkedMeta.pathHash });
    }
  };

  const importLocalFiles = async (fileList: FileList) => {
    const picker = pickerRef.current;
    pickerRef.current = null;
    if (!picker) return;
    const { intent, match } = picker;
    const files = Array.from(fileList);
    for (let i = 0; i < files.length; i++) {
      if (!intent.current()) return;
      const file = files[i]!;
      try {
        const onProgress = parsingProgress(intent, file.name);
        onProgress({ stage: 'reading', percent: 0 });
        const result = await importBookStream({
          relativePath: `local/${file.name}`,
          fileName: file.name,
          stream: file.stream(),
          signal: intent.signal,
          totalSizeHint: file.size,
          zipCodepage,
          onProgress,
        });
        await handleIngestResult(intent, result, files.length === 1, i === 0 ? match : null);
      } catch (err) {
        if (intent.current() && !(err instanceof DOMException && err.name === 'AbortError')) {
          setErrorMsg(parseError(err));
          await refreshLibrary();
        }
      } finally {
        if (intent.current()) setBusyLabel(null);
      }
    }
  };

  const importDevTestBook = __DEV_TEST_BOOKS__
    ? async (entry: DevTestBookItem) => {
        const intent = beginOpen();
        try {
          const onProgress = parsingProgress(intent, entry.name);
          onProgress({ stage: 'reading', percent: 0 });
          const res = await fetch(`./__dev-test-books/${encodeURIComponent(entry.name)}`, {
            signal: intent.signal,
          });
          if (!intent.current()) return;
          if (!res.ok || !res.body) {
            throw new Error(`HTTP ${res.status}`);
          }
          const result = await importBookStream({
            relativePath: `test-books/${entry.name}`,
            fileName: entry.name,
            stream: res.body,
            signal: intent.signal,
            totalSizeHint: entry.size,
            zipCodepage,
            onProgress,
          });
          await handleIngestResult(intent, result, true);
        } catch (err) {
          if (intent.current() && !(err instanceof DOMException && err.name === 'AbortError'))
            setErrorMsg(parseError(err));
        } finally {
          if (intent.current()) setBusyLabel(null);
        }
      }
    : undefined;

  const handlePickArchiveBook = async (entry: ZipBookEntry) => {
    if (!archiveChoice) return;
    const intent = beginOpen(true);
    const onProgress = parsingProgress(intent, entry.fileName);
    onProgress({ stage: 'reading', percent: 0 });
    try {
      const result = await importArchiveEntryFromOpfs({
        opfsKey: archiveChoice.opfsKey,
        relativePath: archiveChoice.archivePath,
        fileName: archiveChoice.archiveName,
        zipCodepage,
        archiveEntryIndex: entry.entryIndex,
        cachedWithoutReading: archiveChoice.cacheOnly,
        signal: intent.signal,
        onProgress,
      });
      if (!intent.current()) return;
      setArchiveChoice(null);
      if (result.kind === 'book' && archiveChoice.linkSource) {
        result.metadata = await archiveChoice.linkSource(result.metadata);
      }
      if (archiveChoice.cacheOnly && result.kind === 'book') {
        if (archiveChoice.pinAfterCache)
          await new CacheManager().setPinned(result.metadata.pathHash, true);
        await refreshLibrary();
      } else {
        await handleIngestResult(intent, result, true);
      }
    } catch (err) {
      if (intent.current() && !(err instanceof DOMException && err.name === 'AbortError'))
        setErrorMsg(parseError(err));
    } finally {
      if (intent.current()) setBusyLabel(null);
    }
  };

  const resolveProviderForCloudItem = async (
    item: Pick<UnifiedHistoryItem, 'sourceId' | 'sourceUri'>
  ) => {
    const uri = item.sourceUri ? parseSourceUri(item.sourceUri) : null;
    const match = resolveCloudHistorySource(
      getConnectionStore().getBookSourceProviders(),
      item.sourceId,
      uri
    );
    return match && (await match.isAuthenticated().catch(() => false)) ? match : null;
  };

  const getConnectedCloudBookSources = async (): Promise<BookSourceProvider[]> => {
    const candidates = getConnectionStore().getBookSourceProviders();
    const authed: BookSourceProvider[] = [];
    for (const p of candidates) {
      if (await p.isAuthenticated().catch(() => false)) {
        authed.push(p);
      }
    }
    return authed;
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
        if (res.failedBookUpdates) {
          showToast(t('reader.bookUpdatesPending', { count: res.failedBookUpdates }));
        } else if (res.syncedBooks > 0 || res.pulledBooks > 0) {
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
        showToast(formatCloudError(res, t));
      }
    } catch (err) {
      console.error('[LibraryView] Manual sync failed:', err);
      showToast(formatCloudError(err, t));
    } finally {
      setIsSyncingDrawer(false);
    }
  }, [isSyncingDrawer, refreshLibrary, showToast, t]);

  const openCloudEntry = async (
    intent: OpenIntent,
    sourceProvider: BookSourceProvider,
    entry: CloudFileEntry,
    options?: {
      cacheOnly?: boolean;
      pinAfterCache?: boolean;
      preferredMember?: BookMetadata;
      archiveInnerPath?: string;
    }
  ) => {
    if (!intent.current()) return;
    try {
      setBusyLabel(
        t(options?.cacheOnly ? 'library.downloadingBook' : 'library.downloadAndOpen', {
          name: entry.name,
        })
      );
      const res = await openOrCacheCloudBook({
        sourceProvider,
        entry,
        zipCodepage,
        pinAfterCache: options?.pinAfterCache,
        cacheOnly: options?.cacheOnly,
        preferredMember: options?.preferredMember,
        archiveInnerPath: options?.archiveInnerPath,
        syncEngine: getCloudSyncEngine(),
        signal: intent.signal,
        onDownloadProgress: (dl) => {
          if (!intent.current()) return;
          setBusyLabel(
            t(dl.resuming ? 'library.resumingDownloadProgress' : 'library.downloadingProgress', {
              name: entry.name,
              percent: dl.percent,
              downloaded: formatBytes(dl.downloadedBytes),
              total: dl.totalBytes > 0 ? formatBytes(dl.totalBytes) : '?',
            })
          );
        },
        onProgress: (prog) => {
          if (intent.current() && (prog.percent >= 20 || prog.stage !== 'reading')) {
            setBusyLabel(t('library.parsingProgress', { name: entry.name, percent: prog.percent }));
          }
        },
      });
      if (!intent.current()) return;
      if (res.kind === 'archive-directory') {
        setArchiveChoice({
          opfsKey: res.opfsKey,
          archivePath: res.archivePath,
          archiveName: res.archiveName,
          entries: res.entries,
          linkSource: res.linkSource,
          cacheOnly: options?.cacheOnly,
          pinAfterCache: options?.pinAfterCache,
        });
        return;
      }
      await refreshLibrary();
      if (!intent.current()) return;
      if (res.kind === 'book' && res.updatedFromCloud) {
        showToast(t('library.cloudBookRefreshed', { name: res.metadata.title || entry.name }));
      }
      if (!options?.cacheOnly) {
        setCloudLookupHint(null);
        navigateTo({ name: 'reader', pathHash: res.metadata.pathHash });
      }
    } catch (err) {
      if (!intent.current() || (err instanceof DOMException && err.name === 'AbortError')) {
        return;
      }
      console.error('[LibraryView] Cloud open failed:', err);
      if (err instanceof BookParseError) {
        setErrorMsg(t('library.unreadableBook', { name: err.fileName }));
        await refreshLibrary();
      } else if (err instanceof DownloadInterruptedError) {
        setErrorMsg(
          t('library.downloadInterrupted', {
            percent: err.percent,
            downloaded: formatBytes(err.downloadedBytes),
            total: err.totalSize > 0 ? formatBytes(err.totalSize) : '?',
          })
        );
      } else if (err instanceof CloudStorageError || err instanceof TypeError) {
        setErrorMsg(formatCloudError(err, t));
      } else {
        setErrorMsg(parseError(err));
      }
    } finally {
      if (intent.current()) {
        setBusyLabel(null);
        setPartialRefreshNonce((n) => n + 1);
      }
    }
  };

  const openUncachedHistoryItem = async (
    intent: OpenIntent,
    item: UnifiedHistoryItem,
    pinAfterImport: boolean,
    cacheOnly = pinAfterImport
  ) => {
    if (!isSupportedReaderFormat(item.format)) {
      showToast(t('library.unsupportedFormatToast', { format: `.${item.format.toLowerCase()}` }));
      return;
    }
    setBusyLabel(t('common.loading'));
    if (!isLocalOriginItem(item) && item.relativePath) {
      const provider = await resolveProviderForCloudItem(item);
      if (!intent.current()) return;
      if (provider) {
        const path = stripLocalCloudCachePrefix(item.relativePath).split('::')[0]!;
        const liveMeta = await probeCloudMetadata(provider, path);
        if (!intent.current()) return;
        await openCloudEntry(
          intent,
          provider,
          liveMeta ?? {
            id: item.bookId ?? path,
            name: item.archiveInnerPath ? path.split('/').pop() || item.fileName : item.fileName,
            relativePath: path,
            isFolder: false,
            size: item.fileSize ?? 0,
            mtime: item.lastReadAt,
          },
          { cacheOnly, pinAfterCache: pinAfterImport, archiveInnerPath: item.archiveInnerPath }
        );
        return;
      }
    }
    if (cacheOnly && !pinAfterImport) {
      setBusyLabel(null);
      showToast(t('library.cacheSourceUnavailable'));
      return;
    }
    const connectedSources = await getConnectedCloudBookSources();
    if (!intent.current()) return;
    setBusyLabel(null);
    if (connectedSources.length === 0) {
      pickLocalFile(intent, { item, pinAfterImport });
      return;
    }
    setUncachedPromptState({
      item,
      sources: connectedSources,
      pinAfterImport,
    });
  };

  const handleOpenHistoryItem = async (item: UnifiedHistoryItem) => {
    rememberLibraryScroll(null);
    const intent = beginOpen();
    if (item.localBook) {
      const cached = item.localBook;
      const online = typeof navigator === 'undefined' || navigator.onLine !== false;
      if (online && cached.sourceId && cached.opfsKey) {
        setBusyLabel(t('common.loading'));
        const provider = await resolveProviderForCloudItem(cached).catch(() => null);
        if (!intent.current()) return;
        if (provider) {
          const outerPath = stripLocalCloudCachePrefix(cached.relativePath).split('::')[0]!;
          const liveMeta = await probeCloudMetadata(provider, outerPath);
          if (!intent.current()) return;
          if (liveMeta && !liveMeta.isFolder && hasRemoteBookVersionChanged(cached, liveMeta)) {
            await openCloudEntry(intent, provider, liveMeta, {
              preferredMember: cached.archiveInnerPath ? cached : undefined,
            });
            return;
          }
        }
      }
      navigateTo({ name: 'reader', pathHash: cached.pathHash });
      return;
    }
    await openUncachedHistoryItem(intent, item, false);
  };

  const toggleCachedPin = async (item: UnifiedHistoryItem) => {
    if (!item.localBook) return;
    const cache = new CacheManager();
    // One pinned copy is enough for offline reading. Unpin all copies represented
    // by the active badge, including an older source that is no longer visible.
    const targets = item.isPinned
      ? (item.copies ?? [item]).filter((copy) => copy.localBook?.isPinned)
      : [item];
    for (const copy of targets) {
      if (copy.localBook) await cache.setPinned(copy.localBook.pathHash, !item.isPinned);
    }
    await refreshLibrary();
  };

  const handleTogglePinHistoryItem = async (item: UnifiedHistoryItem) => {
    const intent = beginOpen();
    if (item.localBook) {
      await toggleCachedPin(item);
      return;
    }
    await openUncachedHistoryItem(intent, item, true);
  };

  const clearLongPressTimer = () => {
    if (longPressTimerRef.current !== null) {
      window.clearTimeout(longPressTimerRef.current);
      longPressTimerRef.current = null;
    }
    longPressPointRef.current = null;
  };

  const cache = new CacheManager();
  const activeCloudProvider = useMemo(
    () =>
      activeCloudSourceId
        ? (getConnectionStore().getBookSourceProvider(activeCloudSourceId) ?? null)
        : null,
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- Registry changes invalidate the cached provider even for the same ID.
    [activeCloudSourceId, connState]
  );

  const handleLibraryRefresh = useCallback(() => {
    void refreshLibrary();
  }, [refreshLibrary]);

  const canExitCloud = activeCloudProvider !== null;
  useLayoutEffect(() => {
    if (!canExitCloud || !onCloudExitChange) return;
    onCloudExitChange(closeCloudBrowser);
    return () => onCloudExitChange(null);
  }, [canExitCloud, closeCloudBrowser, onCloudExitChange]);

  const handleOpenActiveCloudBook = (entry: CloudFileEntry) => {
    if (activeCloudProvider) {
      void openCloudEntry(beginOpen(), activeCloudProvider, entry);
    }
  };

  const handleCacheOrPinActiveCloudBook = (entry: CloudFileEntry, cachedMeta?: BookMetadata) => {
    const intent = beginOpen();
    if (cachedMeta) {
      void new CacheManager()
        .setPinned(cachedMeta.pathHash, !cachedMeta.isPinned)
        .then(refreshLibrary);
    } else if (activeCloudProvider) {
      void openCloudEntry(intent, activeCloudProvider, entry, {
        cacheOnly: true,
        pinAfterCache: false,
      });
    }
  };

  const { pinnedHistoryCount, orderedHistoryItems } = useMemo(() => {
    const pinned: UnifiedHistoryItem[] = [];
    const other: UnifiedHistoryItem[] = [];
    for (const item of historyItems) {
      (item.isPinned ? pinned : other).push(item);
    }
    return {
      pinnedHistoryCount: pinned.length,
      orderedHistoryItems: pinned.length > 0 ? [...pinned, ...other] : historyItems,
    };
  }, [historyItems]);

  const removeBook = async (item: UnifiedHistoryItem, action: 'cache' | 'history') => {
    const cache = new CacheManager();
    if (action === 'cache') {
      if (item.localBook) {
        // Retain progress from the most recently read copy last.
        for (const copy of [...(item.copies ?? [item])].reverse()) {
          if (copy.localBook) await cache.evictBook(copy.localBook.pathHash);
        }
        await refreshLibrary();
      }
      return;
    }
    const copies = item.copies ?? [item];
    const retainedIds = new Set(
      historyItems
        .filter((other) => other.key !== item.key)
        .flatMap((item) => (item.copies ?? [item]).map(historyBookId))
        .filter((id): id is string => id !== undefined)
    );
    for (const copy of copies) {
      if (copy.localBook) {
        const id = historyBookId(copy);
        await cache.removeFromHistory(copy.localBook.pathHash, {
          preserveIndexEntry: Boolean(id && retainedIds.has(id)),
        });
      }
    }
    const syncEngine = getCloudSyncEngine();
    const removed = new Set<string>();
    for (const copy of copies) {
      const effectiveBookId = historyBookId(copy);
      if (effectiveBookId && retainedIds.has(effectiveBookId)) continue;
      if (effectiveBookId && removed.has(effectiveBookId)) continue;
      if (effectiveBookId) removed.add(effectiveBookId);
      const sourceUri = copy.archiveInnerPath ? undefined : copy.sourceUri;
      const pathSuffix =
        isLocalOriginItem(copy) && !sourceUri && copy.relativePath
          ? normalizePathSuffix(copy.relativePath)
          : undefined;
      if (syncEngine) {
        await syncEngine.removeBookFromHistory({
          bookId: effectiveBookId,
          sourceUri,
          pathSuffix,
          pathHash: copy.localBook?.pathHash,
        });
      } else {
        await deleteCoverThumbnailForBook({
          bookId: effectiveBookId,
          pathHash: copy.localBook?.pathHash,
          sourcePathKey: resolveCloudSourcePathKey({
            sourceId: copy.sourceId ?? copy.localBook?.sourceId,
            relativePath: copy.relativePath ?? copy.localBook?.relativePath,
            sourceUri: copy.sourceUri ?? copy.localBook?.sourceUri,
          }),
        }).catch(() => {});
        await removeLocalProgressIndexEntries({
          bookId: effectiveBookId,
          sourceUri,
          pathSuffix,
        });
      }
    }
    await refreshLibrary();
  };

  const visibleHistoryItems = orderedHistoryItems.slice(0, visibleCount);
  const hasMoreHistoryItems = visibleCount < historyItems.length;

  useEffect(() => {
    setVisibleCount((prev) =>
      Math.max(
        RECENT_RENDER_BATCH_SIZE,
        Math.min(prev, historyItems.length || RECENT_RENDER_BATCH_SIZE)
      )
    );
  }, [historyItems.length]);

  useEffect(() => {
    if (activeCloudProvider || !hasMoreHistoryItems) return;
    const el = loadMoreSentinelRef.current;
    if (!el || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setVisibleCount((prev) => Math.min(historyItems.length, prev + RECENT_RENDER_BATCH_SIZE));
        }
      },
      { rootMargin: '200px 0px' }
    );
    observer.observe(el);
    return () => {
      observer.disconnect();
    };
  }, [activeCloudProvider, hasMoreHistoryItems, historyItems.length]);

  return (
    <div class="library-stack" data-testid="library-view">
      <input
        ref={fileInputRef}
        type="file"
        multiple
        accept=".fb2,.epub,.txt,.docx,.doc,.rtf,.pdf,.djvu,.djv,.zip,.fb2.zip"
        class="sr-only"
        data-testid="file-input"
        onClick={() => {
          if (!pickerRef.current) pickerRef.current = { intent: beginOpen(), match: null };
        }}
        onCancel={() => {
          if (pickerRef.current?.intent.current()) cancelOpen();
        }}
        onChange={(e) => {
          const input = e.target as HTMLInputElement;
          if (input.files?.length) {
            void importLocalFiles(input.files);
            input.value = '';
          }
        }}
      />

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
              onClick={() => {
                cancelOpen();
                setDrawerOpen(true);
              }}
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
          onClick={() => setShowClearConfirm(true)}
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

      {busyLabel && (
        <div
          class="status-banner"
          role="status"
          data-testid="parse-progress"
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: '8px',
          }}
        >
          <span>{busyLabel}</span>
          <button
            type="button"
            class="nav-btn"
            data-testid="cloud-download-cancel-btn"
            onClick={() => {
              cancelOpen();
              setPartialRefreshNonce((n) => n + 1);
            }}
          >
            {t('common.cancel')}
          </button>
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
            <button type="button" class="nav-btn" onClick={cancelOpen}>
              {t('library.cancelArchive')}
            </button>
          </div>
          <ul class="book-list">
            {archiveChoice.entries.map((entry) => (
              <li
                key={entry.entryIndex}
                class="book-row book-row-clickable"
                onClick={() => {
                  void handlePickArchiveBook(entry);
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
        <LazyCloudBrowserView
          sourceProvider={activeCloudProvider}
          cachedBooks={books}
          progressIndex={progressIndex}
          busy={busyLabel !== null}
          partialRefreshNonce={partialRefreshNonce}
          lookupHint={cloudLookupHint}
          onBack={closeCloudBrowser}
          onDirectoryNavigate={cancelOpen}
          onLibraryRefresh={handleLibraryRefresh}
          onOpenCloudBook={handleOpenActiveCloudBook}
          onCacheOrPinCloudBook={handleCacheOrPinActiveCloudBook}
        />
      ) : cachedPath !== null ? (
        booksLoaded ? (
          <CachedBooksView
            books={books}
            connections={connState.connections}
            path={cachedPath}
            onNavigate={navigateCachedLibrary}
            onReady={restoreLibraryScroll}
            onOpen={(book) => {
              rememberLibraryScroll(cachedPath);
              navigateTo({ name: 'reader', pathHash: book.pathHash });
            }}
            onActions={(book) =>
              setContextItem({
                key: book.pathHash,
                title: book.title,
                author: book.authors[0],
                format: book.format,
                percent: 0,
                lastReadAt: book.lastOpenedAt,
                isCached: true,
                isPinned: book.isPinned,
                localBook: book,
                fileName: book.fileName,
              })
            }
          />
        ) : (
          <p role="status">{t('common.loading')}</p>
        )
      ) : (
        <>
          <div
            class="quick-sources-strip"
            role="navigation"
            aria-label={t('library.quickSourcesAria')}
            data-testid="quick-sources-strip"
          >
            {connState.connections
              .filter((c) => c.enabled)
              .map((conn) => (
                <button
                  key={conn.sourceId}
                  type="button"
                  class="quick-source-chip"
                  data-testid={`quick-source-${conn.sourceId}`}
                  onClick={() => {
                    setCloudLookupHint(null);
                    openCloudBrowserForSource(conn.sourceId);
                  }}
                >
                  {conn.providerType === 'dropbox' ? (
                    <DropboxIcon className="ui-icon" />
                  ) : conn.providerType === 'webdav' ? (
                    <WebDavServerIcon className="ui-icon" />
                  ) : (
                    <CloudIcon className="ui-icon" />
                  )}
                  <span>{conn.displayName}</span>
                </button>
              ))}
            <button
              type="button"
              class="quick-source-chip"
              data-testid="quick-source-local"
              onClick={() => pickLocalFile(beginOpen())}
            >
              <LocalFileIcon className="ui-icon" />
              <span>{t('library.quickSourceDevice')}</span>
            </button>
          </div>

          <section class="card" data-testid="recent-books-section">
            <div class="library-header-row">
              <h1 style={{ margin: 0, fontSize: '1.25rem' }}>{t('library.recentTitle')}</h1>
            </div>

            {historyItems.length === 0 ? (
              <p class="muted" data-testid="library-empty-recent" style={{ marginBottom: 0 }}>
                {t('library.emptyRecent')}
              </p>
            ) : (
              <>
                <ul class="book-list" data-testid="cached-books-list">
                  {visibleHistoryItems.map((item, index) => {
                    const dateText = formatShortDate(item.lastReadAt);
                    return (
                      <Fragment key={item.key}>
                        {pinnedHistoryCount > 0 &&
                          (index === 0 || index === pinnedHistoryCount) && (
                            <li role="presentation">
                              <h2 class="recent-group-heading">
                                {index === 0 ? t('library.recentPinned') : t('library.recentOther')}
                              </h2>
                            </li>
                          )}
                        <li
                          class="book-row book-row-clickable recent-book-row"
                          data-testid={
                            item.localBook
                              ? `book-row-${item.localBook.pathHash}`
                              : `book-row-${item.key}`
                          }
                          onClick={(e) => {
                            if (e.detail !== 0 && suppressNextClickRef.current) {
                              suppressNextClickRef.current = false;
                              return;
                            }
                            void handleOpenHistoryItem(item);
                          }}
                          onContextMenu={(e) => {
                            e.preventDefault();
                            setContextItem(item);
                          }}
                          onTouchStart={(e) => {
                            suppressNextClickRef.current = false;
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
                                  setContextItem(item);
                                }
                              }}
                            >
                              <span class="book-row-title">{item.title}</span>
                            </button>
                            <div class="book-row-meta recent-book-author">
                              {item.author || t('reader.authorUnknown')}
                            </div>
                            <div class="book-row-meta book-row-status-meta">
                              <strong>
                                {t('library.percentComplete', { percent: item.percent })}
                              </strong>
                              {dateText && (
                                <span>{t('library.lastReadAt', { date: dateText })}</span>
                              )}
                              {item.fileSize ? (
                                <span class="recent-book-size">{formatBytes(item.fileSize)}</span>
                              ) : null}
                              {item.isCached ? (
                                <>
                                  <span
                                    class={item.isPinned ? 'badge-pinned' : 'badge-cached-green'}
                                    data-testid="book-status-cached"
                                  >
                                    {item.isPinned ? t('library.pinned') : t('library.cached')}
                                  </span>
                                  <span
                                    class={
                                      isLocalOriginItem(item)
                                        ? 'badge-local-source'
                                        : 'badge-cloud-source'
                                    }
                                    title={
                                      isLocalOriginItem(item)
                                        ? t('library.sourceLocalBadge')
                                        : item.providerType === 'dropbox'
                                          ? 'Dropbox'
                                          : t('library.sourceCloudBadge')
                                    }
                                    data-testid="book-status-source"
                                    data-source-type={item.providerType ?? 'local'}
                                  >
                                    {renderSourceIcon(item.providerType)}
                                  </span>
                                </>
                              ) : isLocalOriginItem(item) ? (
                                <span
                                  class="badge-local-source"
                                  title={t('library.sourceLocalBadge')}
                                  data-testid="book-status-local"
                                  data-source-type="local"
                                >
                                  <LocalFileIcon className="cloud-source-icon" />
                                </span>
                              ) : (
                                <span
                                  class="badge-cloud-source"
                                  title={
                                    item.providerType === 'dropbox'
                                      ? 'Dropbox'
                                      : t('library.sourceCloudBadge')
                                  }
                                  data-testid="book-status-cloud"
                                  data-source-type={item.providerType ?? 'cloud'}
                                >
                                  {renderSourceIcon(item.providerType)}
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
                              class="nav-btn icon-only-btn"
                              data-testid={
                                item.localBook
                                  ? `context-btn-${item.localBook.pathHash}`
                                  : `context-btn-${item.key}`
                              }
                              aria-label={t('library.bookActionsMenu')}
                              aria-haspopup="dialog"
                              title={t('library.bookActionsMenu')}
                              onClick={() => setContextItem(item)}
                            >
                              <MoreVerticalIcon className="ui-icon" />
                            </button>
                          </div>
                        </li>
                      </Fragment>
                    );
                  })}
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
        </>
      )}

      {showClearConfirm && storageBreakdown && (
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
          isPinned={contextItem.isPinned}
          onTogglePin={() => void handleTogglePinHistoryItem(contextItem)}
          onDownloadCache={
            !contextItem.isCached && !isLocalOriginItem(contextItem) && !!contextItem.relativePath
              ? () => void openUncachedHistoryItem(beginOpen(), contextItem, false, true)
              : undefined
          }
          onBookProperties={() =>
            cachedPath === null
              ? setPropertiesKey(contextItem.key)
              : setCachedPropertiesHash(contextItem.key)
          }
          onRemoveFromCache={() => setBookRemoval({ item: contextItem, action: 'cache' })}
          onRemoveFromHistory={
            cachedPath === null
              ? () => setBookRemoval({ item: contextItem, action: 'history' })
              : undefined
          }
          onClose={() => setContextItem(null)}
        />
      )}

      {bookRemoval && (
        <ConfirmDialog
          title={t(
            bookRemoval.action === 'cache' ? 'library.removeFromCache' : 'library.removeFromHistory'
          )}
          message={[
            t(
              bookRemoval.action === 'cache'
                ? 'library.removeCacheBody'
                : 'library.removeHistoryBody',
              { title: bookRemoval.item.title }
            ),
            (bookRemoval.item.copies?.length ?? 1) > 1
              ? t('library.removeGroupedCopies', { count: bookRemoval.item.copies!.length })
              : '',
          ]
            .filter(Boolean)
            .join(' ')}
          confirmLabel={t(
            bookRemoval.action === 'cache' ? 'library.removeFromCache' : 'library.removeFromHistory'
          )}
          cancelLabel={t('common.cancel')}
          confirmDanger
          onCancel={() => setBookRemoval(null)}
          onConfirm={async () => {
            if (bookRemovalInProgress.current) return;
            bookRemovalInProgress.current = true;
            setBookRemoval(null);
            try {
              await removeBook(bookRemoval.item, bookRemoval.action);
            } catch (error) {
              setErrorMsg(formatCloudError(error, t));
              await refreshLibrary();
            } finally {
              bookRemovalInProgress.current = false;
            }
          }}
        />
      )}

      {propertiesItem && (
        <BookPropertiesModal
          book={
            propertiesItem.localBook
              ? { ...propertiesItem.localBook, isPinned: propertiesItem.isPinned }
              : {
                  pathHash: propertiesItem.key,
                  relativePath:
                    propertiesItem.sourceUri ??
                    propertiesItem.relativePath ??
                    propertiesItem.fileName,
                  archiveInnerPath: propertiesItem.archiveInnerPath,
                  title: propertiesItem.title,
                  authors: propertiesItem.author ? [propertiesItem.author] : [],
                  format: propertiesItem.format,
                  fileSize: propertiesItem.fileSize,
                  syncBookId: propertiesItem.bookId,
                  cached: false,
                }
          }
          onEncodingChange={() => void refreshLibrary()}
          onTogglePin={() => {
            if (!propertiesItem.localBook) setPropertiesKey(null);
            void handleTogglePinHistoryItem(propertiesItem);
          }}
          onClose={() => setPropertiesKey(null)}
        />
      )}

      {cachedProperties && (
        <BookPropertiesModal
          book={cachedProperties}
          onEncodingChange={() => void refreshLibrary()}
          onTogglePin={() =>
            void cache
              .setPinned(cachedProperties.pathHash, !cachedProperties.isPinned)
              .then(refreshLibrary)
          }
          onClose={() => setCachedPropertiesHash(null)}
        />
      )}

      <LibrarySideDrawer
        open={drawerOpen}
        zipCodepage={zipCodepage}
        devBooks={devBooks}
        syncing={isSyncingDrawer}
        onChangeZipCodepage={(nextCp) => {
          setZipCodepage(nextCp);
          saveZipCodepage(nextCp);
        }}
        onTriggerLocalFilePicker={() => pickLocalFile(beginOpen())}
        onOpenCloudSource={(sourceId) => {
          setCloudLookupHint(null);
          openCloudBrowserForSource(sourceId);
        }}
        onOpenCloudConnections={() => setConnectionsOpen(true)}
        onImportDevBook={importDevTestBook}
        onSyncNow={() => {
          void handleManualLibrarySync();
        }}
        onClose={() => setDrawerOpen(false)}
      />

      {connectionsOpen && (
        <LazyCloudConnectionsModal
          open={connectionsOpen}
          onNotify={showToast}
          onClose={() => {
            setConnectionsOpen(false);
            void refreshLibrary();
          }}
        />
      )}

      {uncachedPromptState && (
        <UncachedBookPromptModal
          item={uncachedPromptState.item}
          sources={uncachedPromptState.sources}
          onOpenFromDevice={() => {
            pickLocalFile(beginOpen(), {
              item: uncachedPromptState.item,
              pinAfterImport: uncachedPromptState.pinAfterImport,
            });
          }}
          onOpenFromCloudSource={(sourceId) => {
            const hint = formatBookLookupHint(uncachedPromptState.item);
            setUncachedPromptState(null);
            setCloudLookupHint(hint);
            openCloudBrowserForSource(sourceId);
          }}
          onCancel={cancelOpen}
        />
      )}

      {toastMsg && (
        <div class="reader-toast" role="status" data-testid="library-toast">
          {toastMsg}
        </div>
      )}
    </div>
  );
}
