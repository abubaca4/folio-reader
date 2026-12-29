import { useEffect, useRef, useState } from 'preact/hooks';
import { parseCloudHashRoute } from '@/router/hashRouter';
import { filterBrowsableCloudEntries } from '@/storage';
import { type BookSourceProvider, type CloudFileEntry } from '@/storage/providers';
import { type MetadataCatalogFile } from '@/sync';
import { CloudSearchWorkerClient } from '../cloudSearchClient';
import type { Dispatch, StateUpdater } from 'preact/hooks';
import type { CloudSortState } from './cloudDisplayPreferences';
import type { useCloudDirectory } from './useCloudDirectory';
import type { useCloudBrowserCatalog } from './useCloudBrowserCatalog';
import { crawlCloudSubfolders } from './search/crawlCloudSubfolders';
import { useCachedSubfolderEntries } from './search/useCachedSubfolderEntries';

type CloudDirectory = ReturnType<typeof useCloudDirectory>;
type CloudCatalog = ReturnType<typeof useCloudBrowserCatalog>;
interface NetworkSearchOptions {
  sourceProviderRef: { current: BookSourceProvider };
  debouncedQuery: string;
  effectiveMetadataMode: boolean;
  currentPath: string;
  sourceId: string;
  searchCrawlNonce: number;
  entriesRef: CloudDirectory['entriesRef'];
  bfsAbortRef: { current: AbortController | null };
  bypassSearchTtlRef: { current: boolean };
  setSubfolderSearchProgress: Dispatch<StateUpdater<{ done: number; total: number } | null>>;
  setCrawlDiscoveredEntries: Dispatch<StateUpdater<CloudFileEntry[]>>;
  setIsSearchingRemote: Dispatch<StateUpdater<boolean>>;
  setRemoteSearchResults: Dispatch<StateUpdater<CloudFileEntry[] | null>>;
}
const SEARCH_REMOTE_DEBOUNCE_MS = 250;

interface CloudBrowserSearchOptions {
  sourceProviderRef: { current: BookSourceProvider };
  initialPath: string;
  directory: CloudDirectory;
  catalog: CloudCatalog;
  sortState: CloudSortState;
}

export function useCloudBrowserSearch(options: CloudBrowserSearchOptions) {
  const { sourceProviderRef, initialPath, directory, catalog, sortState } = options;
  const sourceProvider = sourceProviderRef.current;
  const sourceId = sourceProvider.sourceId;
  const { currentPath, entries, entriesRef, loadDirectory } = directory;
  const { metadataCatalog, metadataCatalogEnabled } = catalog;
  const state = useCloudSearchState(options);
  const {
    searchQuery,
    effectiveMetadataMode,
    searchWorkerRef,
    debouncedQuery,
    searchCrawlNonce,
    remoteSearchResults,
    crawlDiscoveredEntries,
    setWorkerSearchResults,
    bfsAbortRef,
    bypassSearchTtlRef,
    setSubfolderSearchProgress,
    setCrawlDiscoveredEntries,
    setIsSearchingRemote,
    setRemoteSearchResults,
    setSearchCrawlNonce,
  } = state;
  useCloudSearchWorker({
    searchWorkerRef,
    initialPath,
    loadDirectory,
    searchQuery,
    effectiveMetadataMode,
    currentPath,
    sourceProvider,
    entries,
    sortState,
    remoteSearchResults,
    crawlDiscoveredEntries,
    metadataCatalog,
    metadataCatalogEnabled,
    setWorkerSearchResults,
  });
  useNetworkSearch({
    sourceProviderRef,
    debouncedQuery,
    effectiveMetadataMode,
    currentPath,
    sourceId,
    searchCrawlNonce,
    entriesRef,
    bfsAbortRef,
    bypassSearchTtlRef,
    setSubfolderSearchProgress,
    setCrawlDiscoveredEntries,
    setIsSearchingRemote,
    setRemoteSearchResults,
  });

  const handleRefreshFolderClick = () => {
    void loadDirectory(currentPath, { explicitRefresh: true });
    if (searchQuery.trim() && typeof sourceProvider.searchFiles !== 'function') {
      bypassSearchTtlRef.current = true;
      setSearchCrawlNonce((n) => n + 1);
    }
  };

  return { ...state, handleRefreshFolderClick };
}

function useCloudSearchState({
  sourceProviderRef,
  initialPath,
  directory,
  catalog,
}: CloudBrowserSearchOptions) {
  const sourceId = sourceProviderRef.current.sourceId;
  const { loadDirectory } = directory;
  const { hasIndexedCatalog, setCatalogStatusMsg } = catalog;
  const initialPathRef = useRef(initialPath);
  initialPathRef.current = initialPath;
  const [searchQuery, setSearchQuery] = useState('');
  const [searchByMetadata, setSearchByMetadata] = useState(false);
  const [debouncedQuery, setDebouncedQuery] = useState('');
  const [workerSearchResults, setWorkerSearchResults] = useState<CloudFileEntry[] | null>(null);
  const [crawlDiscoveredEntries, setCrawlDiscoveredEntries] = useState<CloudFileEntry[]>([]);
  const [subfolderSearchProgress, setSubfolderSearchProgress] = useState<{
    done: number;
    total: number;
  } | null>(null);
  const [searchCrawlNonce, setSearchCrawlNonce] = useState(0);
  const [remoteSearchResults, setRemoteSearchResults] = useState<CloudFileEntry[] | null>(null);
  const [isSearchingRemote, setIsSearchingRemote] = useState(false);
  const bfsAbortRef = useRef<AbortController | null>(null);
  const bypassSearchTtlRef = useRef(false);
  const searchWorkerRef = useCloudSearchClient(bfsAbortRef);

  useEffect(() => {
    bfsAbortRef.current?.abort();
    bfsAbortRef.current = null;
    searchWorkerRef.current?.cancelPending();
    setSearchQuery('');
    setSearchByMetadata(false);
    setDebouncedQuery('');
    setWorkerSearchResults(null);
    setRemoteSearchResults(null);
    setCrawlDiscoveredEntries([]);
    setSubfolderSearchProgress(null);
    setCatalogStatusMsg(null);

    void loadDirectory(getCloudStartPath(sourceId, initialPathRef.current), {
      historyMode: 'none',
    });
  }, [sourceId, initialPath, loadDirectory, setCatalogStatusMsg, searchWorkerRef]);

  const effectiveMetadataMode = searchByMetadata && hasIndexedCatalog;

  useDebouncedCloudQuery({
    searchQuery,
    bfsAbortRef,
    searchWorkerRef,
    setSubfolderSearchProgress,
    setDebouncedQuery,
    setWorkerSearchResults,
    setRemoteSearchResults,
    setCrawlDiscoveredEntries,
    setIsSearchingRemote,
  });
  const handleStopSubfolderSearch = () => {
    bfsAbortRef.current?.abort();
    bfsAbortRef.current = null;
    setSubfolderSearchProgress(null);
  };

  const clearSearch = () => {
    searchWorkerRef.current?.cancelPending();
    setSearchQuery('');
    setDebouncedQuery('');
    setWorkerSearchResults(null);
    setRemoteSearchResults(null);
  };
  const clearFolderSearch = () => {
    handleStopSubfolderSearch();
    setSearchQuery('');
    setDebouncedQuery('');
    setRemoteSearchResults(null);
    setCrawlDiscoveredEntries([]);
  };
  return {
    searchQuery,
    setSearchQuery,
    searchByMetadata,
    setSearchByMetadata,
    workerSearchResults,
    isSearchingRemote,
    subfolderSearchProgress,
    handleStopSubfolderSearch,
    clearFolderSearch,
    clearSearch,
    effectiveMetadataMode,
    searchWorkerRef,
    debouncedQuery,
    searchCrawlNonce,
    remoteSearchResults,
    crawlDiscoveredEntries,
    setWorkerSearchResults,
    bfsAbortRef,
    bypassSearchTtlRef,
    setSubfolderSearchProgress,
    setCrawlDiscoveredEntries,
    setIsSearchingRemote,
    setRemoteSearchResults,
    setSearchCrawlNonce,
  };
}

function getCloudStartPath(sourceId: string, initialPath: string) {
  if (typeof window === 'undefined') return initialPath;
  const parsed = parseCloudHashRoute(window.location.hash);
  return parsed?.sourceId === sourceId ? parsed.path : initialPath;
}

function useDebouncedCloudQuery({
  searchQuery,
  bfsAbortRef,
  searchWorkerRef,
  setSubfolderSearchProgress,
  setDebouncedQuery,
  setWorkerSearchResults,
  setRemoteSearchResults,
  setCrawlDiscoveredEntries,
  setIsSearchingRemote,
}: Pick<
  NetworkSearchOptions,
  | 'bfsAbortRef'
  | 'setSubfolderSearchProgress'
  | 'setRemoteSearchResults'
  | 'setCrawlDiscoveredEntries'
  | 'setIsSearchingRemote'
> & {
  searchQuery: string;
  searchWorkerRef: { current: CloudSearchWorkerClient | null };
  setDebouncedQuery: (query: string) => void;
  setWorkerSearchResults: (entries: CloudFileEntry[] | null) => void;
}) {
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
  }, [
    searchQuery,
    bfsAbortRef,
    searchWorkerRef,
    setSubfolderSearchProgress,
    setDebouncedQuery,
    setWorkerSearchResults,
    setRemoteSearchResults,
    setCrawlDiscoveredEntries,
    setIsSearchingRemote,
  ]);
}

function useCloudSearchWorker({
  searchWorkerRef,
  initialPath,
  loadDirectory,
  searchQuery,
  effectiveMetadataMode,
  currentPath,
  sourceProvider,
  entries,
  sortState,
  remoteSearchResults,
  crawlDiscoveredEntries,
  metadataCatalog,
  metadataCatalogEnabled,
  setWorkerSearchResults,
}: {
  searchWorkerRef: { current: CloudSearchWorkerClient | null };
  initialPath: string;
  loadDirectory: CloudDirectory['loadDirectory'];
  searchQuery: string;
  effectiveMetadataMode: boolean;
  currentPath: string;
  sourceProvider: BookSourceProvider;
  entries: CloudFileEntry[] | null;
  sortState: CloudSortState;
  remoteSearchResults: CloudFileEntry[] | null;
  crawlDiscoveredEntries: CloudFileEntry[];
  metadataCatalog: MetadataCatalogFile | null;
  metadataCatalogEnabled: boolean;
  setWorkerSearchResults: Dispatch<StateUpdater<CloudFileEntry[] | null>>;
}) {
  const cachedSubfolderEntries = useCachedSubfolderEntries({
    sourceId: sourceProvider.sourceId,
    initialPath,
    loadDirectory,
    searchQuery,
    effectiveMetadataMode,
    currentPath,
    entries,
  });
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
    searchWorkerRef,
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
    searchWorkerRef,
    setWorkerSearchResults,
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
}

function useNetworkSearch({
  sourceProviderRef,
  debouncedQuery,
  effectiveMetadataMode,
  currentPath,
  sourceId,
  searchCrawlNonce,
  entriesRef,
  bfsAbortRef,
  bypassSearchTtlRef,
  setSubfolderSearchProgress,
  setCrawlDiscoveredEntries,
  setIsSearchingRemote,
  setRemoteSearchResults,
}: NetworkSearchOptions) {
  const searchSeqRef = useRef(0);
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
          setRemoteSearchResults(filterBrowsableCloudEntries(found));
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

    void crawlCloudSubfolders({
      sourceProviderRef,
      controller,
      entriesRef,
      currentPath,
      bypassTtl,
      setSubfolderSearchProgress,
      setCrawlDiscoveredEntries,
    });

    return () => {
      controller.abort();
      if (bfsAbortRef.current === controller) {
        bfsAbortRef.current = null;
      }
    };
  }, [
    debouncedQuery,
    effectiveMetadataMode,
    currentPath,
    sourceId,
    searchCrawlNonce,
    bfsAbortRef,
    sourceProviderRef,
    bypassSearchTtlRef,
    entriesRef,
    setSubfolderSearchProgress,
    setIsSearchingRemote,
    setCrawlDiscoveredEntries,
    setRemoteSearchResults,
  ]);
}

export function useCloudDirectoryHistory(
  sourceId: string,
  loadDirectory: CloudDirectory['loadDirectory']
) {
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
}

function useCloudSearchClient(bfsAbortRef: { current: AbortController | null }) {
  const searchWorkerRef = useRef<CloudSearchWorkerClient | null>(null);
  useEffect(() => {
    const client = new CloudSearchWorkerClient();
    searchWorkerRef.current = client;
    const stopSearch = () => bfsAbortRef.current?.abort();
    return () => {
      stopSearch();
      client.dispose();
      if (searchWorkerRef.current === client) {
        searchWorkerRef.current = null;
      }
    };
  }, [bfsAbortRef]);
  return searchWorkerRef;
}
