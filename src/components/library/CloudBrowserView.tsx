import { useCallback, useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import {
  BackHistoryIcon,
  DownloadIcon,
  DropboxIcon,
  FilePlusIcon,
  FolderIcon,
  LocalFileIcon,
  MoreVerticalIcon,
  PinIcon,
  RefreshIcon,
  SearchIcon,
  WebDavServerIcon,
} from '@/components/icons';
import { useI18n } from '@/i18n';
import { BookParseError } from '@/parsers/bookParseError';
import { loadSavedZipCodepage } from '@/parsers/localImportHelper';
import { formatCloudHashRoute, parseCloudHashRoute } from '@/router/hashRouter';
import { useOverlayBackHandler } from '@/router/overlayHistory';
import {
  CloudStorageError,
  type CoverThumbnailRecord,
  evictDirectoryCachePrefix,
  formatCloudError,
  getAllCoverThumbnails,
  getCachedDirectoryListing,
  getConnectionStore,
  isSupportedCloudBookFileName,
  joinRelativePosixPath,
  listCachedDirectoriesForAccount,
  listPartialDownloadsForAccount,
  normalizeCachedDirectoryPath,
  type PartialDownloadRecord,
  putCachedDirectoryListing,
  resolveCanonicalBookThumbnailId,
  subscribeCoverThumbnailsUpdated,
  type CachedDirectoryRecord,
  useCloudConnections,
  validateCloudEntryName,
} from '@/storage';
import {
  stripLocalCloudCachePrefix,
  type BookSourceProvider,
  type CloudFileEntry,
} from '@/storage/providers';
import {
  buildCloudSourcePathKey,
  getCloudFileCacheSourceId,
  getCloudSyncEngine,
  getLocalMetadataCatalog,
  handleUploadedCloudBookFile,
  hasRemoteBookVersionChanged,
  matchesCloudCachedAccount,
  mayMatchCloudBookByPath,
  matchBookIdentity,
  matchRemoteEntryProgress,
  type MetadataCatalogEntry,
  type MetadataCatalogFile,
  type ProgressIndexEntry,
  subscribeMetadataCatalogUpdated,
  syncRemoteMetadataCatalogIfNeeded,
  updateLocalMetadataCatalogOnDeleteOrRename,
} from '@/sync';
import type { BookMetadata } from '@/types/book';
import { formatBytes, formatShortDate } from '@/utils/formatBytes';
import { CloudSearchWorkerClient } from './cloudSearchClient';
import { MetadataCatalogScanControl } from './MetadataCatalogScanControl';
import { CloudFolderDownloadDialog } from './CloudFolderDownloadDialog';

export type CloudViewMode = 'xlarge' | 'large' | 'medium' | 'small' | 'list' | 'details' | 'tiles';
export type CloudSortField = 'name' | 'mtime' | 'size';
export type CloudSortDirection = 'asc' | 'desc';

export interface CloudSortState {
  field: CloudSortField;
  dir: CloudSortDirection;
  foldersFirst: boolean;
}

export interface CloudBrowserViewProps {
  sourceProvider: BookSourceProvider;
  cachedBooks: BookMetadata[];
  progressIndex: readonly ProgressIndexEntry[];
  busy: boolean;
  initialPath?: string;
  partialRefreshNonce?: number;
  lookupHint?: string | null;
  onBack: () => void;
  onDirectoryNavigate?: () => void;
  onOpenCloudBook: (entry: CloudFileEntry) => void;
  onCacheOrPinCloudBook: (entry: CloudFileEntry, cachedMeta?: BookMetadata) => void;
  onLibraryRefresh?: () => void;
}

const VIEW_MODE_STORAGE_KEY = 'folio-reader-cloud-view-mode-v1';
const SORT_PREF_STORAGE_KEY = 'folio-reader-cloud-sort-v1';
const SEARCH_REMOTE_DEBOUNCE_MS = 250;
export const CLOUD_LIST_RENDER_BATCH_SIZE = 60;
export const CLOUD_MOBILE_BREAKPOINT_PX = 768;
export const SEARCH_CACHE_TTL_MS = 5 * 60 * 1000;
const SEARCH_BFS_CONCURRENCY = 5;

const VALID_VIEW_MODES: ReadonlySet<CloudViewMode> = new Set([
  'xlarge',
  'large',
  'medium',
  'small',
  'list',
  'details',
  'tiles',
]);

/**
 * Natural collator fixed to 'en' locale with base sensitivity so numbers sort numerically
 * (Book 2 < Book 10), Latin A-Z sorts before Cyrillic А-Я regardless of UI locale,
 * and Cyrillic 'ё' stays alongside 'е'.
 */
export const NATURAL_LATIN_FIRST_COLLATOR = new Intl.Collator('en', {
  numeric: true,
  sensitivity: 'base',
});

let memoryViewMode: CloudViewMode | null = null;
let memorySortPref: CloudSortState = { field: 'name', dir: 'asc', foldersFirst: true };

export function getDefaultCloudViewMode(
  viewportWidth = typeof window !== 'undefined' ? window.innerWidth : 1024
): CloudViewMode {
  return viewportWidth < CLOUD_MOBILE_BREAKPOINT_PX ? 'list' : 'details';
}

export function resetSavedCloudViewModeForTests(): void {
  memoryViewMode = null;
}

export function readSavedCloudViewMode(): CloudViewMode {
  try {
    if (typeof window !== 'undefined' && typeof window.localStorage?.getItem === 'function') {
      const raw = window.localStorage.getItem(VIEW_MODE_STORAGE_KEY);
      if (raw === 'icons') {
        memoryViewMode = 'large';
        return 'large';
      }
      if (raw && VALID_VIEW_MODES.has(raw as CloudViewMode)) {
        memoryViewMode = raw as CloudViewMode;
        return memoryViewMode;
      }
    }
  } catch {
    // Ignore storage access errors.
  }
  return memoryViewMode ?? getDefaultCloudViewMode();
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
        const foldersFirst = typeof parsed.foldersFirst === 'boolean' ? parsed.foldersFirst : true;
        memorySortPref = { field, dir, foldersFirst };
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
  dir: CloudSortDirection,
  foldersFirst = true
): CloudFileEntry[] {
  const mult = dir === 'asc' ? 1 : -1;
  return [...items].sort((a, b) => {
    if (foldersFirst && a.isFolder !== b.isFolder) {
      return a.isFolder ? -1 : 1;
    }
    if (field === 'mtime') {
      const diff = (a.mtime || 0) - (b.mtime || 0);
      if (diff !== 0) return diff * mult;
    } else if (field === 'size') {
      const diff = (a.size || 0) - (b.size || 0);
      if (diff !== 0) return diff * mult;
    } else {
      const cmp = NATURAL_LATIN_FIRST_COLLATOR.compare(a.name, b.name);
      if (cmp !== 0) return cmp * mult;
    }
    return NATURAL_LATIN_FIRST_COLLATOR.compare(a.name, b.name);
  });
}

function isWithinPrefix(candidatePath: string, prefixPath: string): boolean {
  const normCandidate = normalizeCachedDirectoryPath(candidatePath).toLowerCase();
  const normPrefix = normalizeCachedDirectoryPath(prefixPath).toLowerCase();
  if (!normPrefix) return true;
  return normCandidate === normPrefix || normCandidate.startsWith(`${normPrefix}/`);
}

function isCachedSubfolderFresh(
  cached: CachedDirectoryRecord | undefined,
  folderMeta: { eTag?: string; mtime?: number },
  nowMs: number,
  bypassTtl: boolean
): cached is CachedDirectoryRecord {
  if (bypassTtl || !cached) return false;
  if (nowMs - cached.updatedAt > SEARCH_CACHE_TTL_MS) return false;
  if (folderMeta.eTag && cached.folderEtag && folderMeta.eTag !== cached.folderEtag) {
    return false;
  }
  if (
    folderMeta.mtime &&
    folderMeta.mtime > 0 &&
    cached.folderMtime !== undefined &&
    folderMeta.mtime !== cached.folderMtime
  ) {
    return false;
  }
  return true;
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

function getParentCloudPath(rawPath: string): string {
  const norm = normalizeCachedDirectoryPath(rawPath);
  const slashIdx = norm.lastIndexOf('/');
  return slashIdx > 0 ? norm.slice(0, slashIdx) : '';
}

function formatCatalogMetaLine(entry: MetadataCatalogEntry): string {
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

export function CloudBrowserView({
  sourceProvider,
  cachedBooks,
  progressIndex,
  busy,
  initialPath = '',
  partialRefreshNonce = 0,
  lookupHint,
  onBack,
  onDirectoryNavigate,
  onOpenCloudBook,
  onCacheOrPinCloudBook,
  onLibraryRefresh,
}: CloudBrowserViewProps) {
  const { t } = useI18n();
  const sourceId = sourceProvider.sourceId;
  const [connState] = useCloudConnections();
  const connConfig = connState.connections.find((c) => c.sourceId === sourceId);
  const metadataCatalogEnabled = Boolean(connConfig?.metadataCatalogEnabled);
  const canWrite = Boolean(sourceProvider.canWrite);
  const [metadataCatalog, setMetadataCatalog] = useState<MetadataCatalogFile | null>(null);
  const [catalogStatusMsg, setCatalogStatusMsg] = useState<string | null>(null);

  const sourceProviderRef = useRef(sourceProvider);
  sourceProviderRef.current = sourceProvider;
  const initialPathRef = useRef(initialPath);
  initialPathRef.current = initialPath;
  const checkedRemoteConfigSourceRef = useRef<string | null>(null);
  const syncedCatalogStateRef = useRef<{ key: string; inFlight: boolean }>({
    key: '',
    inFlight: false,
  });

  const [uploadProgress, setUploadProgress] = useState<{
    index: number;
    total: number;
    fileName: string;
    percent: number;
  } | null>(null);
  const [isCloudDragging, setIsCloudDragging] = useState(false);
  const [writeOpBusy, setWriteOpBusy] = useState(false);
  const [downloadFolder, setDownloadFolder] = useState<CloudFileEntry | null>(null);
  const [showNewFolderModal, setShowNewFolderModal] = useState(false);
  const [newFolderDraft, setNewFolderDraft] = useState('');
  const [newFolderError, setNewFolderError] = useState<string | null>(null);
  const [menuEntry, setMenuEntry] = useState<CloudFileEntry | null>(null);
  const [renameTarget, setRenameTarget] = useState<CloudFileEntry | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const [renameError, setRenameError] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<CloudFileEntry | null>(null);

  const [uploadConfirmation, setUploadConfirmation] = useState<{
    files: File[];
    names: string[];
  } | null>(null);
  const uploadCheckRef = useRef(false);
  const uploadFileInputRef = useRef<HTMLInputElement>(null);
  const uploadAbortRef = useRef<AbortController | null>(null);
  const cloudDropDepthRef = useRef(0);
  const newFolderInputRef = useRef<HTMLInputElement>(null);
  const renameInputRef = useRef<HTMLInputElement>(null);

  const [currentPath, setCurrentPath] = useState('');
  const [entries, setEntries] = useState<CloudFileEntry[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [isUpdating, setIsUpdating] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const [viewMode, setViewMode] = useState<CloudViewMode>(() => readSavedCloudViewMode());
  const [sortState, setSortState] = useState<CloudSortState>(() => readSavedCloudSort());

  const [searchQuery, setSearchQuery] = useState('');
  const [searchByMetadata, setSearchByMetadata] = useState(false);
  const [debouncedQuery, setDebouncedQuery] = useState('');
  const [workerSearchResults, setWorkerSearchResults] = useState<CloudFileEntry[] | null>(null);
  const [visibleCount, setVisibleCount] = useState(CLOUD_LIST_RENDER_BATCH_SIZE);
  const [cachedSubfolderEntries, setCachedSubfolderEntries] = useState<CloudFileEntry[]>([]);
  const [crawlDiscoveredEntries, setCrawlDiscoveredEntries] = useState<CloudFileEntry[]>([]);
  const [subfolderSearchProgress, setSubfolderSearchProgress] = useState<{
    done: number;
    total: number;
  } | null>(null);
  const [searchCrawlNonce, setSearchCrawlNonce] = useState(0);
  const [remoteSearchResults, setRemoteSearchResults] = useState<CloudFileEntry[] | null>(null);
  const [isSearchingRemote, setIsSearchingRemote] = useState(false);

  const loadSeqRef = useRef(0);
  const searchSeqRef = useRef(0);
  const bfsAbortRef = useRef<AbortController | null>(null);
  const bypassSearchTtlRef = useRef(false);
  const entriesRef = useRef<CloudFileEntry[] | null>(entries);
  entriesRef.current = entries;
  const searchWorkerRef = useRef<CloudSearchWorkerClient | null>(null);
  const loadMoreSentinelRef = useRef<HTMLDivElement>(null);
  const tRef = useRef(t);
  tRef.current = t;

  useOverlayBackHandler(Boolean(showNewFolderModal || renameTarget || menuEntry), () => {
    if (renameTarget) {
      setRenameTarget(null);
    } else if (showNewFolderModal) {
      setShowNewFolderModal(false);
    } else if (menuEntry) {
      setMenuEntry(null);
    }
  });

  useEffect(() => {
    if (!menuEntry) return;
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMenuEntry(null);
    };
    window.addEventListener('keydown', handleKey, true);
    return () => window.removeEventListener('keydown', handleKey, true);
  }, [menuEntry]);

  useEffect(() => {
    if (showNewFolderModal) {
      window.setTimeout(() => newFolderInputRef.current?.focus(), 0);
    }
  }, [showNewFolderModal]);

  useEffect(() => {
    if (!renameTarget) return;
    const input = renameInputRef.current;
    if (!input) return;
    window.setTimeout(() => {
      input.focus();
      const val = input.value;
      if (renameTarget.isFolder) {
        input.setSelectionRange(0, val.length);
      } else {
        const lower = val.toLowerCase();
        const stemEnd = lower.endsWith('.fb2.zip')
          ? Math.max(0, val.length - 8)
          : val.lastIndexOf('.') > 0
            ? val.lastIndexOf('.')
            : val.length;
        input.setSelectionRange(0, stemEnd);
      }
    }, 0);
  }, [renameTarget]);

  const loadDirectory = useCallback(
    async (
      rawPath: string,
      options?: {
        explicitRefresh?: boolean;
        folderMeta?: { eTag?: string; mtime?: number };
        historyMode?: 'push' | 'replace' | 'none';
      }
    ): Promise<CloudFileEntry[] | null> => {
      const activeSource = sourceProviderRef.current;
      const activeSourceId = activeSource.sourceId;
      const normalized = normalizeCachedDirectoryPath(rawPath);
      const seq = ++loadSeqRef.current;
      const explicitRefresh = Boolean(options?.explicitRefresh);

      if (options?.historyMode === 'push' || options?.historyMode === 'replace')
        onDirectoryNavigate?.();
      if (
        options?.historyMode === 'push' &&
        typeof window !== 'undefined' &&
        typeof window.history?.pushState === 'function'
      ) {
        const targetHash = formatCloudHashRoute(activeSourceId, normalized);
        if (window.location.hash !== targetHash) {
          const prevState =
            window.history.state && typeof window.history.state === 'object'
              ? (window.history.state as Record<string, unknown>)
              : {};
          window.history.pushState(
            {
              ...prevState,
              folioCloudSourceId: activeSourceId,
              folioCloudPath: normalized,
            },
            '',
            targetHash
          );
        }
      } else if (
        options?.historyMode === 'replace' &&
        typeof window !== 'undefined' &&
        typeof window.history?.replaceState === 'function'
      ) {
        const targetHash = formatCloudHashRoute(activeSourceId, normalized);
        if (window.location.hash !== targetHash) {
          const prevState =
            window.history.state && typeof window.history.state === 'object'
              ? (window.history.state as Record<string, unknown>)
              : {};
          window.history.replaceState(
            {
              ...prevState,
              folioCloudSourceId: activeSourceId,
              folioCloudPath: normalized,
            },
            '',
            targetHash
          );
        }
      }

      setCurrentPath(normalized);
      setErrorMsg(null);

      let hadCached = false;
      try {
        const cached = await getCachedDirectoryListing(activeSourceId, normalized);
        if (loadSeqRef.current !== seq) return null;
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
        if (loadSeqRef.current !== seq) return null;
        setEntries(null);
        setLoading(true);
        setIsUpdating(false);
      }

      try {
        const live = await activeSource.listDirectory(normalized);
        if (loadSeqRef.current !== seq) return null;
        const filtered = filterSupportedEntries(live);
        await putCachedDirectoryListing(
          activeSourceId,
          normalized,
          filtered,
          options?.folderMeta
        ).catch(() => {});
        if (loadSeqRef.current !== seq) return null;
        setEntries(filtered);
        setErrorMsg(null);
        return filtered;
      } catch (err) {
        if (loadSeqRef.current !== seq) return null;
        if (isNotFoundCloudError(err)) {
          await evictDirectoryCachePrefix(activeSourceId, normalized).catch(() => {});
          setEntries([]);
          setErrorMsg(formatCloudError(err, tRef.current));
        } else {
          console.error('[CloudBrowserView] Directory load failed:', err);
          if (!hadCached || explicitRefresh) {
            setErrorMsg(formatCloudError(err, tRef.current));
          }
        }
        return null;
      } finally {
        if (loadSeqRef.current === seq) {
          setLoading(false);
          setIsUpdating(false);
        }
      }
    },
    [sourceId, onDirectoryNavigate]
  );

  useEffect(() => {
    const client = new CloudSearchWorkerClient();
    searchWorkerRef.current = client;
    return () => {
      loadSeqRef.current += 1;
      bfsAbortRef.current?.abort();
      client.dispose();
      if (searchWorkerRef.current === client) {
        searchWorkerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    bfsAbortRef.current?.abort();
    bfsAbortRef.current = null;
    searchWorkerRef.current?.cancelPending();
    setSearchQuery('');
    setSearchByMetadata(false);
    setDebouncedQuery('');
    setWorkerSearchResults(null);
    setRemoteSearchResults(null);
    setCachedSubfolderEntries([]);
    setCrawlDiscoveredEntries([]);
    setSubfolderSearchProgress(null);
    setCatalogStatusMsg(null);
    setVisibleCount(CLOUD_LIST_RENDER_BATCH_SIZE);

    let startPath = initialPathRef.current;
    if (typeof window !== 'undefined') {
      const parsed = parseCloudHashRoute(window.location.hash);
      if (parsed && parsed.sourceId === sourceId) {
        startPath = parsed.path;
      }
    }
    void loadDirectory(startPath, { historyMode: 'none' });
  }, [sourceId, initialPath, loadDirectory]);

  // Keep subfolder in sync with mobile/OS browser Back gesture (`popstate`)
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onPopstate = () => {
      const parsed = parseCloudHashRoute(window.location.hash);
      if (parsed && parsed.sourceId === sourceId) {
        void loadDirectory(parsed.path, { historyMode: 'none' });
      }
    };
    window.addEventListener('popstate', onPopstate);
    return () => {
      window.removeEventListener('popstate', onPopstate);
    };
  }, [sourceId, loadDirectory]);

  // Cross-device auto-apply + catalog load from IndexedDB (runs at most once per account open/switch)
  useEffect(() => {
    let active = true;
    const syncStore = getConnectionStore();
    if (syncedCatalogStateRef.current.key.split(':')[0] !== sourceId) {
      syncedCatalogStateRef.current = { key: '', inFlight: false };
    }

    const syncCatalog = async () => {
      let remoteConfigLastIndexedAt: number | null | undefined;
      let performedRemoteConfigCheck = false;
      if (checkedRemoteConfigSourceRef.current !== sourceId) {
        checkedRemoteConfigSourceRef.current = sourceId;
        performedRemoteConfigCheck = true;
        const cfgRes = await syncStore
          .applyRemoteCloudConfig(sourceId, { allowAutoApplySubfolder: false })
          .catch(() => ({ found: false, remoteConfig: undefined }));
        if (!active) return;
        remoteConfigLastIndexedAt = cfgRes.remoteConfig?.metadataCatalog.lastIndexedAt ?? null;
      }

      const effectiveEnabled =
        Boolean(syncStore.getConnection(sourceId)?.metadataCatalogEnabled) ||
        metadataCatalogEnabled;
      if (!effectiveEnabled) {
        if (active) setMetadataCatalog(null);
        return;
      }

      const local = await getLocalMetadataCatalog(sourceId).catch(() => null);
      if (!active) return;
      if (local) {
        setMetadataCatalog(local);
      }

      const syncKey = `${sourceId}:enabled`;
      if (syncedCatalogStateRef.current.inFlight || syncedCatalogStateRef.current.key === syncKey) {
        return;
      }
      syncedCatalogStateRef.current = { key: syncKey, inFlight: true };
      try {
        const currentProv = sourceProviderRef.current;
        const ownSync = syncStore.getSyncProvider(sourceId);
        const activeSyncId = syncStore.getActiveSyncSourceId();
        const fallbackSync =
          activeSyncId && activeSyncId !== sourceId ? syncStore.getActiveSyncProvider() : null;
        const synced = await syncRemoteMetadataCatalogIfNeeded({
          sourceProvider: currentProv,
          syncProvider: ownSync,
          fallbackSyncProvider: fallbackSync,
          localCatalog: local,
          remoteConfigLastIndexedAt,
          skipCloudConfigCheck: performedRemoteConfigCheck,
        }).catch(() => local);
        if (active && synced) {
          setMetadataCatalog(synced);
        }
      } finally {
        syncedCatalogStateRef.current.inFlight = false;
      }
    };

    void syncCatalog();
    const unsub = subscribeMetadataCatalogUpdated((updatedSourceId) => {
      if (updatedSourceId === sourceId) {
        void getLocalMetadataCatalog(sourceId)
          .then((local) => {
            if (active) setMetadataCatalog(local);
          })
          .catch(() => {});
      }
    });
    return () => {
      active = false;
      unsub();
    };
  }, [sourceId, metadataCatalogEnabled]);

  const hasIndexedCatalog =
    metadataCatalogEnabled && Boolean(metadataCatalog && metadataCatalog.entries.length > 0);
  const effectiveMetadataMode = searchByMetadata && hasIndexedCatalog;

  // Debounce ONLY remote/BFS network search (~250ms); worker search dispatches immediately (0ms)
  useEffect(() => {
    bfsAbortRef.current?.abort();
    bfsAbortRef.current = null;
    setSubfolderSearchProgress(null);
    const trimmed = searchQuery.trim();
    if (!trimmed) {
      searchWorkerRef.current?.cancelPending();
      setDebouncedQuery('');
      setWorkerSearchResults(null);
      setRemoteSearchResults(null);
      setCrawlDiscoveredEntries([]);
      setIsSearchingRemote(false);
      return;
    }
    const remoteTimer = window.setTimeout(() => {
      setDebouncedQuery(trimmed);
    }, SEARCH_REMOTE_DEBOUNCE_MS);
    return () => {
      window.clearTimeout(remoteTimer);
    };
  }, [searchQuery]);

  // Keep snapshot of locally cached directories under currentPath while searching filenames
  useEffect(() => {
    if (!searchQuery.trim() || effectiveMetadataMode) return;
    let active = true;
    void listCachedDirectoriesForAccount(sourceProvider.sourceId)
      .then((records) => {
        if (!active) return;
        const flat: CloudFileEntry[] = [];
        for (const rec of records) {
          if (isWithinPrefix(rec.normalizedPath, currentPath)) {
            flat.push(...rec.entries);
          }
        }
        setCachedSubfolderEntries(filterSupportedEntries(flat));
      })
      .catch(() => {
        if (active) setCachedSubfolderEntries([]);
      });
    return () => {
      active = false;
    };
  }, [searchQuery, effectiveMetadataMode, currentPath, sourceProvider.sourceId, entries]);

  // Push pre-normalized dataset into search Web Worker whenever entries/catalog update
  useEffect(() => {
    const client = searchWorkerRef.current;
    if (!client) return;
    const combinedFiles: CloudFileEntry[] = [
      ...(entries ?? []),
      ...cachedSubfolderEntries,
      ...crawlDiscoveredEntries,
    ];
    const catalogEntries = metadataCatalogEnabled && metadataCatalog ? metadataCatalog.entries : [];
    client.setDataset(combinedFiles, catalogEntries);
  }, [
    entries,
    cachedSubfolderEntries,
    crawlDiscoveredEntries,
    metadataCatalogEnabled,
    metadataCatalog,
  ]);

  // Dispatch non-blocking search + sort immediately (0ms debounce) to worker (stale responses dropped via monotonic requestId)
  useEffect(() => {
    const q = searchQuery.trim();
    if (!q) {
      setWorkerSearchResults(null);
      return;
    }
    const client = searchWorkerRef.current;
    if (!client) return;
    let cancelled = false;
    void client
      .search({
        query: q,
        mode: effectiveMetadataMode ? 'metadata' : 'filename',
        currentPath,
        sortField: sortState.field,
        sortDir: sortState.dir,
        foldersFirst: sortState.foldersFirst,
        remoteEntries: effectiveMetadataMode ? undefined : (remoteSearchResults ?? undefined),
      })
      .then((matched) => {
        if (cancelled || matched === null) return;
        setWorkerSearchResults(matched);
      });
    return () => {
      cancelled = true;
    };
  }, [
    searchQuery,
    effectiveMetadataMode,
    currentPath,
    sortState,
    remoteSearchResults,
    entries,
    cachedSubfolderEntries,
    crawlDiscoveredEntries,
    metadataCatalog,
    metadataCatalogEnabled,
  ]);

  // Execute provider native searchFiles OR cancellable BFS (filename mode only; metadata mode searches indexed catalog in worker)
  useEffect(() => {
    const trimmed = debouncedQuery.trim();
    if (!trimmed || effectiveMetadataMode) {
      setIsSearchingRemote(false);
      return;
    }

    const currentProv = sourceProviderRef.current;
    if (typeof currentProv.searchFiles === 'function') {
      const mySeq = ++searchSeqRef.current;
      setIsSearchingRemote(true);
      void currentProv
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
      return;
    }

    const controller = new AbortController();
    bfsAbortRef.current?.abort();
    bfsAbortRef.current = controller;
    const bypassTtl = bypassSearchTtlRef.current;
    bypassSearchTtlRef.current = false;

    const runBfs = async () => {
      const activeProv = sourceProviderRef.current;
      const activeSourceId = activeProv.sourceId;
      const existingRecords = await listCachedDirectoriesForAccount(activeSourceId).catch(
        () => [] as CachedDirectoryRecord[]
      );
      if (controller.signal.aborted) return;

      const cacheMap = new Map<string, CachedDirectoryRecord>();
      for (const rec of existingRecords) {
        cacheMap.set(rec.normalizedPath.toLowerCase(), rec);
      }

      const queuedSet = new Set<string>([currentPath.toLowerCase()]);
      interface FolderQueueItem {
        relativePath: string;
        eTag?: string;
        mtime?: number;
      }
      const queue: FolderQueueItem[] = [];
      const enqueueFolders = (items: readonly CloudFileEntry[]) => {
        for (const item of items) {
          if (!item.isFolder) continue;
          const norm = normalizeCachedDirectoryPath(item.relativePath);
          const key = norm.toLowerCase();
          if (!queuedSet.has(key) && isWithinPrefix(norm, currentPath)) {
            queuedSet.add(key);
            queue.push({ relativePath: norm, eTag: item.eTag, mtime: item.mtime });
          }
        }
      };

      const rootEntries =
        entriesRef.current ?? cacheMap.get(currentPath.toLowerCase())?.entries ?? [];
      enqueueFolders(rootEntries);

      // Process already-fresh cached folders without network first to discover nested uncached folders
      const networkQueue: FolderQueueItem[] = [];
      const nowMs = Date.now();
      while (queue.length > 0) {
        const next = queue.shift()!;
        const cached = cacheMap.get(next.relativePath.toLowerCase());
        if (isCachedSubfolderFresh(cached, next, nowMs, bypassTtl)) {
          enqueueFolders(cached.entries);
        } else {
          networkQueue.push(next);
        }
      }

      if (networkQueue.length === 0 || controller.signal.aborted) {
        setSubfolderSearchProgress(null);
        return;
      }

      let doneCount = 0;
      let totalCount = networkQueue.length;
      setSubfolderSearchProgress({ done: 0, total: totalCount });

      let cursorIdx = 0;
      const runWorker = async () => {
        while (!controller.signal.aborted) {
          const idx = cursorIdx++;
          const target = networkQueue[idx];
          if (!target) return;
          try {
            const live = await activeProv.listDirectory(target.relativePath);
            if (controller.signal.aborted) return;
            const filtered = filterSupportedEntries(live);
            await putCachedDirectoryListing(activeSourceId, target.relativePath, filtered, {
              eTag: target.eTag,
              mtime: target.mtime,
            }).catch(() => {});
            if (controller.signal.aborted) return;

            if (filtered.length > 0) {
              setCrawlDiscoveredEntries((prev) => [...prev, ...filtered]);
            }
            const beforeLen = networkQueue.length;
            enqueueFolders(filtered);
            while (queue.length > 0) {
              const child = queue.shift()!;
              const cachedChild = cacheMap.get(child.relativePath.toLowerCase());
              if (isCachedSubfolderFresh(cachedChild, child, Date.now(), bypassTtl)) {
                enqueueFolders(cachedChild.entries);
              } else {
                networkQueue.push(child);
              }
            }
            if (networkQueue.length > beforeLen) {
              totalCount = networkQueue.length;
            }
          } catch (err) {
            if (isNotFoundCloudError(err)) {
              await evictDirectoryCachePrefix(activeSourceId, target.relativePath).catch(() => {});
            }
          } finally {
            doneCount += 1;
            if (!controller.signal.aborted) {
              setSubfolderSearchProgress({ done: doneCount, total: totalCount });
            }
          }
        }
      };

      const workerCount = Math.min(SEARCH_BFS_CONCURRENCY, networkQueue.length);
      await Promise.all(Array.from({ length: workerCount }, () => runWorker()));

      if (!controller.signal.aborted) {
        setSubfolderSearchProgress(null);
      }
    };

    void runBfs();
    return () => {
      controller.abort();
      if (bfsAbortRef.current === controller) {
        bfsAbortRef.current = null;
      }
    };
  }, [debouncedQuery, effectiveMetadataMode, currentPath, sourceId, searchCrawlNonce]);

  const catalogByLowerPath = useMemo(() => {
    const map = new Map<string, MetadataCatalogEntry>();
    if (!metadataCatalogEnabled || !metadataCatalog) return map;
    for (const item of metadataCatalog.entries) {
      map.set(normalizeCachedDirectoryPath(item.path).toLowerCase(), item);
    }
    return map;
  }, [metadataCatalogEnabled, metadataCatalog]);

  const isSearchActive = searchQuery.trim().length > 0;

  const displayedEntries = useMemo(() => {
    if (isSearchActive) {
      return workerSearchResults ?? [];
    }
    return sortCloudEntries(entries ?? [], sortState.field, sortState.dir, sortState.foldersFirst);
  }, [isSearchActive, workerSearchResults, entries, sortState]);

  const visibleEntries = useMemo(
    () => displayedEntries.slice(0, visibleCount),
    [displayedEntries, visibleCount]
  );
  const hasMoreEntries = visibleCount < displayedEntries.length;

  useEffect(() => {
    setVisibleCount(CLOUD_LIST_RENDER_BATCH_SIZE);
  }, [searchQuery, searchByMetadata, currentPath, sourceProvider.sourceId, viewMode]);

  useEffect(() => {
    if (!hasMoreEntries) return;
    const sentinel = loadMoreSentinelRef.current;
    if (!sentinel || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver(
      (obsEntries) => {
        if (obsEntries.some((item) => item.isIntersecting)) {
          setVisibleCount((prev) =>
            Math.min(displayedEntries.length, prev + CLOUD_LIST_RENDER_BATCH_SIZE)
          );
        }
      },
      { rootMargin: '200px 0px' }
    );
    observer.observe(sentinel);
    return () => {
      observer.disconnect();
    };
  }, [hasMoreEntries, displayedEntries.length]);

  const cachedByRelativePath = useMemo(() => {
    const map = new Map<string, BookMetadata>();
    const prefix = `cloud/${sourceProvider.sourceId}/`.toLowerCase();
    for (const book of cachedBooks) {
      if (!matchesCloudCachedAccount(sourceProvider, book.sourceUri)) continue;
      const basePath = book.relativePath.split('::')[0]!.toLowerCase();
      if (book.sourceId === sourceProvider.sourceId || basePath.startsWith(prefix)) {
        map.set(stripLocalCloudCachePrefix(basePath), book);
      }
    }
    return map;
  }, [cachedBooks, sourceProvider]);

  const cachedByNameAndSize = useMemo(() => {
    const map = new Map<string, BookMetadata>();
    for (const book of cachedBooks) {
      if (!mayMatchCloudBookByPath(sourceProvider, book)) continue;
      if (book.fileName && book.fileSize > 0) {
        const key = `${book.fileName.trim().toLowerCase()}::${book.fileSize}`;
        if (!map.has(key)) {
          map.set(key, book);
        }
      }
    }
    return map;
  }, [cachedBooks, sourceProvider]);

  const matchingPathProgress = useMemo(
    () => progressIndex.filter((entry) => mayMatchCloudBookByPath(sourceProvider, entry)),
    [progressIndex, sourceProvider]
  );

  const [thumbRecordsById, setThumbRecordsById] = useState<Map<string, CoverThumbnailRecord>>(
    () => new Map()
  );
  const [thumbRecordsBySourcePath, setThumbRecordsBySourcePath] = useState<
    Map<string, CoverThumbnailRecord>
  >(() => new Map());
  const [thumbRev, setThumbRev] = useState(0);
  const [partialsByRemotePath, setPartialsByRemotePath] = useState<
    Map<string, PartialDownloadRecord>
  >(() => new Map());
  const fileCacheSourceId = getCloudFileCacheSourceId(sourceProvider);

  useEffect(() => {
    return subscribeCoverThumbnailsUpdated(() => {
      setThumbRev((r) => r + 1);
    });
  }, []);

  useEffect(() => {
    let active = true;
    void listPartialDownloadsForAccount(fileCacheSourceId)
      .then((rows) => {
        if (!active) return;
        const next = new Map<string, PartialDownloadRecord>();
        for (const row of rows) {
          if (row.downloadedBytes > 0) {
            next.set(normalizeCachedDirectoryPath(row.remotePath).toLowerCase(), row);
          }
        }
        setPartialsByRemotePath(next);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [fileCacheSourceId, cachedBooks, partialRefreshNonce]);

  useEffect(() => {
    let active = true;
    void getAllCoverThumbnails()
      .then((rows) => {
        if (!active) return;
        const byId = new Map<string, CoverThumbnailRecord>();
        const bySourcePath = new Map<string, CoverThumbnailRecord>();
        for (const row of rows) {
          byId.set(row.bookId, row);
          if (row.sourcePathKey) {
            bySourcePath.set(row.sourcePathKey.toLowerCase(), row);
          }
        }
        setThumbRecordsById(byId);
        setThumbRecordsBySourcePath(bySourcePath);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [cachedBooks, progressIndex, thumbRev]);

  const [thumbUrlsById, setThumbUrlsById] = useState<Record<string, string>>({});

  useEffect(() => {
    const createdUrls: string[] = [];
    const nextUrls: Record<string, string> = {};
    if (thumbRecordsById.size > 0 || thumbRecordsBySourcePath.size > 0) {
      for (const entry of displayedEntries) {
        if (entry.isFolder) continue;
        const cachedMeta = cachedByRelativePath.get(entry.relativePath.toLowerCase());
        const sizeBook =
          cachedMeta ??
          (entry.size > 0
            ? cachedByNameAndSize.get(`${entry.name.trim().toLowerCase()}::${entry.size}`)
            : undefined);
        const progressMatch =
          matchRemoteEntryProgress(matchingPathProgress, {
            relativePath: entry.relativePath,
            name: entry.name,
            size: entry.size,
            providerHash: entry.providerHash,
            providerHashKey: sourceProvider.sourceId,
          }) ??
          (sizeBook
            ? matchBookIdentity(progressIndex, {
                contentHash: sizeBook.contentHash,
                fileName: entry.name,
                fileSize: entry.size,
                title: sizeBook.title,
                author: sizeBook.authors[0],
              })
            : null);
        const sourcePathRec = thumbRecordsBySourcePath.get(
          buildCloudSourcePathKey(sourceProvider, entry.relativePath)
        );
        const candidateBookId =
          cachedMeta?.syncBookId ??
          progressMatch?.entry.bookId ??
          (sizeBook ? resolveCanonicalBookThumbnailId(sizeBook) : undefined) ??
          sourcePathRec?.bookId;
        if (!candidateBookId || nextUrls[candidateBookId]) continue;
        const rec = thumbRecordsById.get(candidateBookId) ?? sourcePathRec;
        if (rec?.blob) {
          const objUrl = URL.createObjectURL(rec.blob);
          createdUrls.push(objUrl);
          nextUrls[candidateBookId] = objUrl;
        }
      }
    }
    setThumbUrlsById(nextUrls);
    return () => {
      for (const url of createdUrls) {
        URL.revokeObjectURL(url);
      }
    };
  }, [
    displayedEntries,
    thumbRecordsById,
    thumbRecordsBySourcePath,
    cachedByRelativePath,
    cachedByNameAndSize,
    matchingPathProgress,
    progressIndex,
    sourceProvider,
  ]);

  const breadcrumbs = currentPath ? currentPath.split('/').filter(Boolean) : [];

  const handleViewModeChange = (nextMode: CloudViewMode) => {
    setViewMode(nextMode);
    saveCloudViewMode(nextMode);
  };

  const handleSortFieldChange = (nextField: CloudSortField) => {
    const defaultDir: CloudSortDirection = nextField === 'name' ? 'asc' : 'desc';
    const nextSort: CloudSortState = {
      field: nextField,
      dir: defaultDir,
      foldersFirst: sortState.foldersFirst,
    };
    setSortState(nextSort);
    saveCloudSort(nextSort);
  };

  const toggleSortDirection = () => {
    const nextSort: CloudSortState = {
      field: sortState.field,
      dir: sortState.dir === 'asc' ? 'desc' : 'asc',
      foldersFirst: sortState.foldersFirst,
    };
    setSortState(nextSort);
    saveCloudSort(nextSort);
  };

  const toggleFoldersFirst = (checked: boolean) => {
    const nextSort: CloudSortState = {
      field: sortState.field,
      dir: sortState.dir,
      foldersFirst: checked,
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

  const handleStopSubfolderSearch = () => {
    bfsAbortRef.current?.abort();
    bfsAbortRef.current = null;
    setSubfolderSearchProgress(null);
  };

  const handleRefreshFolderClick = () => {
    void loadDirectory(currentPath, { explicitRefresh: true });
    if (isSearchActive && typeof sourceProvider.searchFiles !== 'function') {
      bypassSearchTtlRef.current = true;
      setSearchCrawlNonce((n) => n + 1);
    }
  };

  const handleEntryClick = (entry: CloudFileEntry) => {
    if (entry.isFolder) {
      bfsAbortRef.current?.abort();
      bfsAbortRef.current = null;
      setSubfolderSearchProgress(null);
      setSearchQuery('');
      setDebouncedQuery('');
      setRemoteSearchResults(null);
      setCrawlDiscoveredEntries([]);
      void loadDirectory(entry.relativePath, {
        folderMeta: { eTag: entry.eTag, mtime: entry.mtime },
        historyMode: 'push',
      });
      return;
    }
    onOpenCloudBook(entry);
  };

  const handleHeaderBackClick = () => {
    if (currentPath !== '') {
      const parentPath = getParentCloudPath(currentPath);
      bfsAbortRef.current?.abort();
      bfsAbortRef.current = null;
      setSubfolderSearchProgress(null);
      setSearchQuery('');
      setDebouncedQuery('');
      setRemoteSearchResults(null);
      setCrawlDiscoveredEntries([]);
      void loadDirectory(parentPath, { historyMode: 'push' });
      return;
    }
    onBack();
  };

  const getEntryMetaInfo = (entry: CloudFileEntry) => {
    if (entry.isFolder) {
      return {
        cachedMeta: undefined,
        hasRemoteUpdate: false,
        catMeta: undefined as MetadataCatalogEntry | undefined,
        thumbUrl: undefined as string | undefined,
        resumePct: null as number | null,
        pct: null as number | null,
        typeLabel: t('library.typeFolder'),
        dateLabel: formatShortDate(entry.mtime),
      };
    }
    const normLower = normalizeCachedDirectoryPath(entry.relativePath).toLowerCase();
    const catMeta = catalogByLowerPath.get(normLower);
    const cachedMeta = cachedByRelativePath.get(entry.relativePath.toLowerCase());
    const hasRemoteUpdate = Boolean(cachedMeta && hasRemoteBookVersionChanged(cachedMeta, entry));
    const partialRec = !cachedMeta
      ? partialsByRemotePath.get(normalizeCachedDirectoryPath(entry.relativePath).toLowerCase())
      : undefined;
    const effectiveTotal = partialRec?.totalSize || entry.size || 0;
    const resumePct =
      partialRec && partialRec.downloadedBytes > 0 && effectiveTotal > 0
        ? Math.min(99, Math.round((partialRec.downloadedBytes / effectiveTotal) * 100))
        : null;
    const sizeBook =
      cachedMeta ??
      (entry.size > 0
        ? cachedByNameAndSize.get(`${entry.name.trim().toLowerCase()}::${entry.size}`)
        : undefined);
    const progressMatch =
      matchRemoteEntryProgress(matchingPathProgress, {
        relativePath: entry.relativePath,
        name: entry.name,
        size: entry.size,
        providerHash: entry.providerHash,
        providerHashKey: sourceProvider.sourceId,
      }) ??
      (sizeBook
        ? matchBookIdentity(progressIndex, {
            contentHash: sizeBook.contentHash,
            fileName: entry.name,
            fileSize: entry.size,
            title: sizeBook.title,
            author: sizeBook.authors[0],
          })
        : null);
    const sourcePathRec = thumbRecordsBySourcePath.get(
      buildCloudSourcePathKey(sourceProvider, entry.relativePath)
    );
    const matchedBookId =
      cachedMeta?.syncBookId ??
      progressMatch?.entry.bookId ??
      (sizeBook ? resolveCanonicalBookThumbnailId(sizeBook) : undefined) ??
      sourcePathRec?.bookId;
    const thumbUrl = matchedBookId ? thumbUrlsById[matchedBookId] : undefined;
    const pct = progressMatch ? Math.round(progressMatch.entry.p * 10) / 10 : null;
    return {
      cachedMeta,
      hasRemoteUpdate,
      catMeta,
      thumbUrl,
      resumePct,
      pct,
      typeLabel: getFileExtensionLabel(entry.name),
      dateLabel: formatShortDate(entry.mtime),
    };
  };

  const renderEntryIcon = (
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

  const handleUploadFiles = async (fileList: FileList | File[]) => {
    if (!canWrite || typeof sourceProvider.uploadFile !== 'function') return;
    const files = Array.from(fileList);
    if (files.length === 0) return;

    uploadAbortRef.current?.abort();
    const controller = new AbortController();
    uploadAbortRef.current = controller;
    setErrorMsg(null);
    setCatalogStatusMsg(null);
    const uploadedFiles: File[] = [];
    const failures: string[] = [];

    try {
      for (let i = 0; i < files.length; i++) {
        const file = files[i]!;
        if (controller.signal.aborted) break;
        setUploadProgress({
          index: i + 1,
          total: files.length,
          fileName: file.name,
          percent: 0,
        });
        await sourceProvider
          .uploadFile(
            currentPath,
            file,
            (loaded, total) => {
              const pct = total > 0 ? Math.min(100, Math.round((loaded / total) * 100)) : 100;
              setUploadProgress({
                index: i + 1,
                total: files.length,
                fileName: file.name,
                percent: pct,
              });
            },
            controller.signal
          )
          .catch((error: unknown) => {
            if (!controller.signal.aborted) failures.push(formatCloudError(error, t));
            throw error;
          });
        uploadedFiles.push(file);
      }
    } catch {
      // A later transfer can fail or be cancelled after earlier files were replaced.
    }
    try {
      if (uploadedFiles.length > 0) {
        const refreshedEntries = await loadDirectory(currentPath, {
          explicitRefresh: true,
          historyMode: 'none',
        });

        let refreshedAnyHistoryOrCache = false;
        for (const uploadedFile of uploadedFiles) {
          const validName = validateCloudEntryName(uploadedFile.name);
          if (!validName || !isSupportedCloudBookFileName(validName)) continue;
          const relPath = joinRelativePosixPath(currentPath, validName);
          const existingCached = cachedByRelativePath.get(relPath.toLowerCase());

          const liveEntry: CloudFileEntry = refreshedEntries?.find(
            (item) => !item.isFolder && item.relativePath.toLowerCase() === relPath.toLowerCase()
          ) ?? {
            id: relPath,
            name: validName,
            relativePath: relPath,
            isFolder: false,
            size: uploadedFile.size,
            mtime: uploadedFile.lastModified || Date.now(),
          };
          const uploadOutcome = await handleUploadedCloudBookFile({
            sourceProvider,
            entry: liveEntry,
            file: uploadedFile,
            existingCachedMeta: existingCached,
            progressIndex,
            zipCodepage: loadSavedZipCodepage(),
            syncEngine: getCloudSyncEngine(),
          }).catch((error: unknown) => {
            failures.push(
              error instanceof BookParseError
                ? t('library.unreadableUpload', { name: uploadedFile.name })
                : formatCloudError(error, t)
            );
            refreshedAnyHistoryOrCache = true;
            return null;
          });
          if (uploadOutcome?.updatedHistoryOrCache) {
            refreshedAnyHistoryOrCache = true;
          }
        }
        if (refreshedAnyHistoryOrCache) {
          onLibraryRefresh?.();
          // Uploads that matched reading history recalculated percent/anchor
          // and queued the book dirty; flush now so other devices see the
          // updated file + position without waiting for the periodic tick.
          void getCloudSyncEngine()?.flushIfDirty();
        }
      }
      if (failures.length) setErrorMsg(failures.join('\n'));
      else if (uploadedFiles.length && !controller.signal.aborted) {
        setCatalogStatusMsg(t('library.uploadComplete', { count: uploadedFiles.length }));
      }
    } catch (err) {
      setErrorMsg([...failures, formatCloudError(err, t)].join('\n'));
    } finally {
      uploadAbortRef.current = null;
      setUploadProgress(null);
    }
  };

  const requestUploadFiles = async (fileList: FileList | File[]) => {
    if (
      !canWrite ||
      !sourceProvider.uploadFile ||
      uploadCheckRef.current ||
      uploadAbortRef.current ||
      uploadConfirmation
    )
      return;
    const files = Array.from(fileList);
    if (files.length === 0) return;
    const sequence = loadSeqRef.current;
    const isCurrent = () =>
      sequence === loadSeqRef.current && sourceProvider === sourceProviderRef.current;
    uploadCheckRef.current = true;
    try {
      const seen = new Set<string>();
      const conflicts = new Set<string>();
      for (const file of files) {
        const name = validateCloudEntryName(file.name);
        if (!name) continue;
        const key = name.toLowerCase();
        if (
          seen.has(key) ||
          (await sourceProvider.getFileMeta(joinRelativePosixPath(currentPath, name)))
        ) {
          conflicts.add(name);
        }
        if (!isCurrent()) return;
        seen.add(key);
      }
      if (conflicts.size > 0) setUploadConfirmation({ files, names: [...conflicts] });
      else void handleUploadFiles(files);
    } catch (error) {
      if (isCurrent()) setErrorMsg(formatCloudError(error, t));
    } finally {
      uploadCheckRef.current = false;
    }
  };

  const handleConfirmNewFolder = async () => {
    if (!canWrite || typeof sourceProvider.createFolder !== 'function') return;
    const valid = validateCloudEntryName(newFolderDraft);
    if (!valid) {
      setNewFolderError(t('library.invalidEntryName'));
      return;
    }
    setWriteOpBusy(true);
    setNewFolderError(null);
    try {
      await sourceProvider.createFolder(currentPath, valid);
      setShowNewFolderModal(false);
      setNewFolderDraft('');
      setCatalogStatusMsg(t('library.folderCreated', { name: valid }));
      await loadDirectory(currentPath, { explicitRefresh: true });
    } catch (err) {
      setNewFolderError(formatCloudError(err, t));
    } finally {
      setWriteOpBusy(false);
    }
  };

  const openRenameDialogFor = (entry: CloudFileEntry) => {
    setMenuEntry(null);
    setRenameError(null);
    setRenameDraft(entry.name);
    setRenameTarget(entry);
  };

  const handleConfirmRename = async () => {
    if (!renameTarget || !canWrite || typeof sourceProvider.renameEntry !== 'function') return;
    const valid = validateCloudEntryName(renameDraft);
    if (!valid) {
      setRenameError(t('library.invalidEntryName'));
      return;
    }
    if (valid === renameTarget.name) {
      setRenameTarget(null);
      return;
    }
    setWriteOpBusy(true);
    setRenameError(null);
    try {
      const target = renameTarget;
      await sourceProvider.renameEntry(target.relativePath, valid, target.isFolder);
      if (target.isFolder) {
        await evictDirectoryCachePrefix(sourceProvider.sourceId, target.relativePath).catch(
          () => {}
        );
      }
      await updateLocalMetadataCatalogOnDeleteOrRename({
        sourceId: sourceProvider.sourceId,
        entryPath: target.relativePath,
        isFolder: target.isFolder,
        newName: valid,
      }).catch(() => {});
      setRenameTarget(null);
      setCatalogStatusMsg(t('library.entryRenamed', { name: valid }));
      await loadDirectory(currentPath, { explicitRefresh: true });
    } catch (err) {
      setRenameError(formatCloudError(err, t));
    } finally {
      setWriteOpBusy(false);
    }
  };

  const handleConfirmDelete = async () => {
    if (!deleteTarget || !canWrite || typeof sourceProvider.deleteEntry !== 'function') return;
    const target = deleteTarget;
    setWriteOpBusy(true);
    setErrorMsg(null);
    try {
      await sourceProvider.deleteEntry(target.relativePath, target.isFolder);
      if (target.isFolder) {
        await evictDirectoryCachePrefix(sourceProvider.sourceId, target.relativePath).catch(
          () => {}
        );
      }
      await updateLocalMetadataCatalogOnDeleteOrRename({
        sourceId: sourceProvider.sourceId,
        entryPath: target.relativePath,
        isFolder: target.isFolder,
      }).catch(() => {});
      setDeleteTarget(null);
      setCatalogStatusMsg(t('library.entryDeleted', { name: target.name }));
      await loadDirectory(currentPath, { explicitRefresh: true });
    } catch (err) {
      setDeleteTarget(null);
      setErrorMsg(formatCloudError(err, t));
    } finally {
      setWriteOpBusy(false);
    }
  };

  const menuCachedBook =
    menuEntry && !menuEntry.isFolder
      ? cachedByRelativePath.get(menuEntry.relativePath.toLowerCase())
      : undefined;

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

  const renderProgressAndCacheInline = (
    entry: CloudFileEntry,
    pct: number | null,
    cachedMeta?: BookMetadata,
    resumePct: number | null = null,
    hasRemoteUpdate = false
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

  return (
    <section
      class="card cloud-browser-section"
      data-testid="cloud-browser-view"
      data-cloud-writable-dropzone={canWrite ? 'true' : undefined}
      onDragEnter={
        canWrite
          ? (e) => {
              if (!e.dataTransfer?.types || !Array.from(e.dataTransfer.types).includes('Files')) {
                return;
              }
              e.preventDefault();
              e.stopPropagation();
              cloudDropDepthRef.current += 1;
              setIsCloudDragging(true);
            }
          : undefined
      }
      onDragOver={
        canWrite
          ? (e) => {
              if (!e.dataTransfer?.types || !Array.from(e.dataTransfer.types).includes('Files')) {
                return;
              }
              e.preventDefault();
              e.stopPropagation();
              e.dataTransfer.dropEffect = 'copy';
            }
          : undefined
      }
      onDragLeave={
        canWrite
          ? (e) => {
              e.stopPropagation();
              cloudDropDepthRef.current = Math.max(0, cloudDropDepthRef.current - 1);
              if (cloudDropDepthRef.current === 0) {
                setIsCloudDragging(false);
              }
            }
          : undefined
      }
      onDrop={
        canWrite
          ? (e) => {
              e.preventDefault();
              e.stopPropagation();
              cloudDropDepthRef.current = 0;
              setIsCloudDragging(false);
              if (e.dataTransfer?.files?.length) {
                void requestUploadFiles(e.dataTransfer.files);
              }
            }
          : undefined
      }
    >
      {canWrite && (
        <input
          ref={uploadFileInputRef}
          type="file"
          multiple
          accept=".fb2,.epub,.txt,.docx,.doc,.rtf,.pdf,.djvu,.djv,.zip,.fb2.zip"
          class="sr-only"
          data-testid="cloud-upload-file-input"
          onChange={(e) => {
            const input = e.currentTarget as HTMLInputElement;
            if (input.files?.length) {
              void requestUploadFiles(input.files);
            }
            input.value = '';
          }}
        />
      )}
      <div class="cloud-browser-header">
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', minWidth: 0 }}>
          <button
            type="button"
            class="nav-btn"
            data-testid="cloud-back-btn"
            title={
              currentPath !== '' ? t('library.upToParentFolder') : t('library.backToRecentBooks')
            }
            aria-label={
              currentPath !== '' ? t('library.upToParentFolder') : t('library.backToRecentBooks')
            }
            onClick={handleHeaderBackClick}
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

        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
          {canWrite && (
            <>
              <button
                type="button"
                class="nav-btn"
                data-testid="cloud-upload-btn"
                disabled={Boolean(uploadProgress) || writeOpBusy}
                onClick={() => uploadFileInputRef.current?.click()}
              >
                <FilePlusIcon className="ui-icon" /> <span>{t('library.uploadFiles')}</span>
              </button>
              <button
                type="button"
                class="nav-btn"
                data-testid="cloud-new-folder-btn"
                disabled={writeOpBusy}
                onClick={() => {
                  setNewFolderError(null);
                  setNewFolderDraft('');
                  setShowNewFolderModal(true);
                }}
              >
                <FolderIcon className="ui-icon" /> <span>{t('library.newFolder')}</span>
              </button>
            </>
          )}
          {metadataCatalogEnabled && (
            <MetadataCatalogScanControl
              compact
              sourceId={sourceProvider.sourceId}
              sourceProvider={sourceProvider}
              onStatusMessage={setCatalogStatusMsg}
            />
          )}
          <button
            type="button"
            class="nav-btn"
            data-testid="cloud-refresh-btn"
            title={t('library.refreshFolderTooltip')}
            aria-label={t('library.refreshFolderTooltip')}
            disabled={loading || isUpdating}
            onClick={handleRefreshFolderClick}
          >
            <RefreshIcon
              className={`ui-icon ${isUpdating || subfolderSearchProgress ? 'icon-spin' : ''}`}
            />{' '}
            <span>{t('library.refreshFolder')}</span>
          </button>
        </div>
      </div>

      {uploadProgress && (
        <div class="cloud-search-progress-banner" role="status" data-testid="cloud-upload-progress">
          <span>
            {t('library.uploadingFileProgress', {
              index: uploadProgress.index,
              total: uploadProgress.total,
              name: uploadProgress.fileName,
              percent: uploadProgress.percent,
            })}
          </span>
          <button
            type="button"
            class="nav-btn"
            data-testid="cloud-upload-cancel-btn"
            onClick={() => uploadAbortRef.current?.abort()}
          >
            {t('common.cancel')}
          </button>
        </div>
      )}

      {isCloudDragging && canWrite && (
        <div class="cloud-drop-inline-banner" data-testid="cloud-drop-overlay">
          <strong>{t('library.cloudDropOverlayHint')}</strong>
        </div>
      )}

      {catalogStatusMsg && (
        <div class="status-banner" role="status" data-testid="cloud-catalog-status">
          <span>{catalogStatusMsg}</span>
          <button type="button" class="nav-btn" onClick={() => setCatalogStatusMsg(null)}>
            {t('common.close')}
          </button>
        </div>
      )}

      {lookupHint && (
        <div class="status-banner" role="status" data-testid="cloud-lookup-hint">
          {t('library.cloudLookingFor', { target: lookupHint })}
        </div>
      )}

      {/* Search + Explorer View Mode & Sort Toolbar */}
      <div class="cloud-explorer-toolbar">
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
                onClick={() => {
                  searchWorkerRef.current?.cancelPending();
                  setSearchQuery('');
                  setDebouncedQuery('');
                  setWorkerSearchResults(null);
                  setRemoteSearchResults(null);
                }}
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
      </div>

      <nav class="cloud-breadcrumbs" aria-label="Folder breadcrumbs">
        <button
          type="button"
          class={`cloud-crumb-btn ${currentPath === '' ? 'cloud-crumb-active' : ''}`}
          onClick={() => {
            setSearchQuery('');
            void loadDirectory('', { historyMode: 'push' });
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
                  void loadDirectory(targetPath, { historyMode: 'push' });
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

      {subfolderSearchProgress && (
        <div class="cloud-search-progress-banner" role="status" data-testid="cloud-search-progress">
          <span>
            {t('library.searchingSubfolders', {
              done: subfolderSearchProgress.done,
              total: subfolderSearchProgress.total,
            })}
          </span>
          <button
            type="button"
            class="nav-btn"
            data-testid="cloud-search-stop-btn"
            onClick={handleStopSubfolderSearch}
          >
            {t('library.stopSearch')}
          </button>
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
              {visibleEntries.map((entry) => {
                const {
                  cachedMeta,
                  hasRemoteUpdate,
                  catMeta,
                  thumbUrl,
                  resumePct,
                  pct,
                  typeLabel,
                  dateLabel,
                } = getEntryMetaInfo(entry);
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
                        {renderEntryIcon(entry, 'sm', thumbUrl)}
                        <div style={{ minWidth: 0 }}>
                          <div class="cloud-entry-name-truncate">{entry.name}</div>
                          {catMeta && (
                            <div
                              class="muted cloud-entry-submeta"
                              data-testid={`cloud-meta-${entry.name}`}
                            >
                              {formatCatalogMetaLine(catMeta)}
                            </div>
                          )}
                          {isSearchActive && entry.relativePath !== entry.name && (
                            <div class="muted cloud-entry-subpath">{entry.relativePath}</div>
                          )}
                        </div>
                        {renderProgressAndCacheInline(
                          entry,
                          pct,
                          cachedMeta,
                          resumePct,
                          hasRemoteUpdate
                        )}
                      </div>
                    </td>
                    <td class="muted cloud-col-mtime">{dateLabel || '—'}</td>
                    <td class="muted cloud-col-size">
                      {entry.isFolder ? '—' : formatBytes(entry.size)}
                    </td>
                    <td class="muted cloud-col-type">{typeLabel}</td>
                    <td class="cloud-col-act" onClick={(e) => e.stopPropagation()}>
                      {renderEntryActions(entry, cachedMeta)}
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
          {visibleEntries.map((entry) => {
            const {
              cachedMeta,
              hasRemoteUpdate,
              catMeta,
              thumbUrl,
              resumePct,
              pct,
              typeLabel,
              dateLabel,
            } = getEntryMetaInfo(entry);
            const isIconTileMode =
              viewMode === 'xlarge' ||
              viewMode === 'large' ||
              viewMode === 'medium' ||
              viewMode === 'small';
            const iconScale: 'xs' | 'sm' | 'md' | 'lg' | 'xl' =
              viewMode === 'xlarge'
                ? 'xl'
                : viewMode === 'large'
                  ? 'lg'
                  : viewMode === 'medium'
                    ? 'md'
                    : viewMode === 'small'
                      ? 'xs'
                      : 'sm';
            const iconWrapClass = isIconTileMode
              ? `cloud-icon-wrap-${viewMode}`
              : 'cloud-folder-icon-wrap';
            return (
              <li
                key={entry.relativePath}
                class={`cloud-entry-card ${isIconTileMode ? 'cloud-entry-icon-card ' : ''}cloud-entry-${viewMode}`}
                data-testid={
                  entry.isFolder ? `cloud-folder-${entry.name}` : `cloud-file-${entry.name}`
                }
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
                    {entry.isFolder ? (
                      <>
                        {viewMode !== 'small' && viewMode !== 'list' && <span>{typeLabel}</span>}
                        {dateLabel && viewMode === 'tiles' && <span> • {dateLabel}</span>}
                      </>
                    ) : viewMode === 'list' ? (
                      <>
                        <span>{typeLabel}</span>
                        <span>{formatBytes(entry.size)}</span>
                        {renderProgressAndCacheInline(
                          entry,
                          pct,
                          cachedMeta,
                          resumePct,
                          hasRemoteUpdate
                        )}
                      </>
                    ) : (
                      <>
                        <span>{formatBytes(entry.size)}</span>
                        {viewMode === 'tiles' && <span> • {typeLabel}</span>}
                        {viewMode === 'tiles' && dateLabel && <span> • {dateLabel}</span>}
                        {pct !== null && (
                          <>
                            {' • '}
                            {renderProgressAndCacheInline(
                              entry,
                              pct,
                              cachedMeta,
                              resumePct,
                              hasRemoteUpdate
                            )}
                          </>
                        )}
                        {pct === null && (cachedMeta || resumePct !== null) && (
                          <>
                            {' '}
                            {renderProgressAndCacheInline(
                              entry,
                              null,
                              cachedMeta,
                              resumePct,
                              hasRemoteUpdate
                            )}
                          </>
                        )}
                      </>
                    )}
                  </div>
                </div>

                <div class="cloud-entry-pin-slot" onClick={(e) => e.stopPropagation()}>
                  {renderEntryActions(entry, cachedMeta)}
                </div>
              </li>
            );
          })}
        </ul>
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

      {menuEntry && (
        <div
          class="modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-labelledby="cloud-actions-title"
          data-testid={`cloud-entry-menu-${menuEntry.name}`}
          onClick={(e) => {
            if (e.target === e.currentTarget) setMenuEntry(null);
          }}
        >
          <div class="modal-dialog card book-context-dialog">
            <div class="modal-header-row">
              <strong class="book-context-title" id="cloud-actions-title">
                {menuEntry.name}
              </strong>
              <button
                type="button"
                class="nav-btn"
                aria-label={t('common.close')}
                onClick={() => setMenuEntry(null)}
              >
                ×
              </button>
            </div>
            <div class="book-context-actions">
              {menuCachedBook && (
                <button
                  type="button"
                  class="nav-btn drawer-action-btn"
                  onClick={() => {
                    onCacheOrPinCloudBook(menuEntry, menuCachedBook);
                    setMenuEntry(null);
                  }}
                >
                  <PinIcon pinned={menuCachedBook.isPinned} className="ui-icon" />
                  {menuCachedBook.isPinned ? t('library.unpin') : t('library.pin')}
                </button>
              )}
              {canWrite && (
                <>
                  <button
                    type="button"
                    class="nav-btn drawer-action-btn"
                    data-testid={`cloud-menu-rename-${menuEntry.name}`}
                    onClick={() => openRenameDialogFor(menuEntry)}
                  >
                    {t('library.rename')}
                  </button>
                  <button
                    type="button"
                    class="nav-btn drawer-action-btn book-context-danger"
                    data-testid={`cloud-menu-delete-${menuEntry.name}`}
                    onClick={() => {
                      setDeleteTarget(menuEntry);
                      setMenuEntry(null);
                    }}
                  >
                    {t('common.delete')}
                  </button>
                </>
              )}
            </div>
          </div>
        </div>
      )}

      {showNewFolderModal && (
        <div
          class="modal-backdrop"
          role="dialog"
          aria-modal="true"
          data-testid="cloud-new-folder-modal"
          onClick={(e) => {
            if (e.target === e.currentTarget && !writeOpBusy) setShowNewFolderModal(false);
          }}
        >
          <div class="modal-dialog card confirm-modal-dialog">
            <div class="modal-header-row">
              <strong>{t('library.newFolder')}</strong>
              <button
                type="button"
                class="nav-btn"
                disabled={writeOpBusy}
                onClick={() => setShowNewFolderModal(false)}
              >
                ×
              </button>
            </div>
            <label class="settings-field" style={{ marginTop: '8px' }}>
              <span>{t('library.newFolderPrompt')}</span>
              <input
                ref={newFolderInputRef}
                type="text"
                class="text-input"
                data-testid="cloud-new-folder-input"
                value={newFolderDraft}
                onInput={(e) => {
                  setNewFolderDraft((e.currentTarget as HTMLInputElement).value);
                  setNewFolderError(null);
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    void handleConfirmNewFolder();
                  } else if (e.key === 'Escape' && !writeOpBusy) {
                    setShowNewFolderModal(false);
                  }
                }}
              />
            </label>
            {newFolderError && (
              <div
                class="error-banner"
                style={{ fontSize: '0.8rem', padding: '6px 8px', marginTop: '6px' }}
              >
                {newFolderError}
              </div>
            )}
            <div class="jump-actions">
              <button
                type="button"
                class="nav-btn"
                disabled={writeOpBusy}
                onClick={() => setShowNewFolderModal(false)}
              >
                {t('common.cancel')}
              </button>
              <button
                type="button"
                class="primary-btn"
                data-testid="cloud-new-folder-submit"
                disabled={writeOpBusy}
                onClick={() => void handleConfirmNewFolder()}
              >
                {t('common.confirm')}
              </button>
            </div>
          </div>
        </div>
      )}

      {renameTarget && (
        <div
          class="modal-backdrop"
          role="dialog"
          aria-modal="true"
          data-testid="cloud-rename-modal"
          onClick={(e) => {
            if (e.target === e.currentTarget && !writeOpBusy) setRenameTarget(null);
          }}
        >
          <div class="modal-dialog card confirm-modal-dialog">
            <div class="modal-header-row">
              <strong>{t('library.rename')}</strong>
              <button
                type="button"
                class="nav-btn"
                disabled={writeOpBusy}
                onClick={() => setRenameTarget(null)}
              >
                ×
              </button>
            </div>
            <label class="settings-field" style={{ marginTop: '8px' }}>
              <span>{t('library.renamePrompt')}</span>
              <input
                ref={renameInputRef}
                type="text"
                class="text-input"
                data-testid="cloud-rename-input"
                value={renameDraft}
                onInput={(e) => {
                  setRenameDraft((e.currentTarget as HTMLInputElement).value);
                  setRenameError(null);
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    void handleConfirmRename();
                  } else if (e.key === 'Escape' && !writeOpBusy) {
                    setRenameTarget(null);
                  }
                }}
              />
            </label>
            {renameError && (
              <div
                class="error-banner"
                style={{ fontSize: '0.8rem', padding: '6px 8px', marginTop: '6px' }}
              >
                {renameError}
              </div>
            )}
            <div class="jump-actions">
              <button
                type="button"
                class="nav-btn"
                disabled={writeOpBusy}
                onClick={() => setRenameTarget(null)}
              >
                {t('common.cancel')}
              </button>
              <button
                type="button"
                class="primary-btn"
                data-testid="cloud-rename-submit"
                disabled={writeOpBusy}
                onClick={() => void handleConfirmRename()}
              >
                {t('common.confirm')}
              </button>
            </div>
          </div>
        </div>
      )}

      {downloadFolder && (
        <CloudFolderDownloadDialog
          folder={downloadFolder}
          provider={sourceProvider}
          onClose={() => setDownloadFolder(null)}
          onRefresh={onLibraryRefresh}
        />
      )}
      {uploadConfirmation && (
        <ConfirmDialog
          title={t('library.replaceCloudFiles')}
          message={t('library.replaceCloudFilesBody', {
            names: uploadConfirmation.names.join(', '),
          })}
          confirmLabel={t('library.replaceCloudFiles')}
          cancelLabel={t('common.cancel')}
          confirmDanger
          onCancel={() => setUploadConfirmation(null)}
          onConfirm={() => {
            if (uploadAbortRef.current) return;
            setUploadConfirmation(null);
            void handleUploadFiles(uploadConfirmation.files);
          }}
        />
      )}

      {deleteTarget && (
        <ConfirmDialog
          title={t('library.deleteItemTitle', { name: deleteTarget.name })}
          message={t(
            deleteTarget.isFolder ? 'library.deleteFolderConfirm' : 'library.deleteFileConfirm',
            { name: deleteTarget.name }
          )}
          confirmLabel={t('common.delete')}
          cancelLabel={t('common.cancel')}
          confirmDanger
          onConfirm={() => void handleConfirmDelete()}
          onCancel={() => {
            if (!writeOpBusy) setDeleteTarget(null);
          }}
        />
      )}
    </section>
  );
}
