import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import { useI18n } from '@/i18n';
import { formatCloudHashRoute } from '@/router/hashRouter';
import {
  CloudStorageError,
  evictDirectoryCachePrefix,
  formatCloudError,
  filterBrowsableCloudEntries,
  getCachedDirectoryListing,
  normalizeCachedDirectoryPath,
  putCachedDirectoryListing,
} from '@/storage';
import { type BookSourceProvider, type CloudFileEntry } from '@/storage/providers';

export interface DirectoryLoadOptions {
  explicitRefresh?: boolean;
  folderMeta?: { eTag?: string; mtime?: number };
  historyMode?: 'push' | 'replace' | 'none';
}

export function useCloudDirectory(
  sourceProviderRef: { current: BookSourceProvider },
  onDirectoryNavigate?: () => void
) {
  const { t } = useI18n();
  const [currentPath, setCurrentPath] = useState('');
  const [entries, setEntries] = useState<CloudFileEntry[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [isUpdating, setIsUpdating] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const loadSeqRef = useRef(0);
  const entriesRef = useRef<CloudFileEntry[] | null>(entries);
  entriesRef.current = entries;
  const tRef = useRef(t);
  tRef.current = t;
  const loadDirectory = useCallback(
    async (rawPath: string, options?: DirectoryLoadOptions): Promise<CloudFileEntry[] | null> => {
      const activeSource = sourceProviderRef.current;
      const activeSourceId = activeSource.sourceId;
      const normalized = normalizeCachedDirectoryPath(rawPath);
      const seq = ++loadSeqRef.current;
      const explicitRefresh = Boolean(options?.explicitRefresh);

      if (options?.historyMode === 'push' || options?.historyMode === 'replace') {
        onDirectoryNavigate?.();
        updateCloudHistory(options.historyMode, activeSourceId, normalized);
      }
      setCurrentPath(normalized);
      setErrorMsg(null);

      const cached = await readDirectoryCache(activeSourceId, normalized);
      if (loadSeqRef.current !== seq) return null;
      const hadCached = cached !== null;
      setEntries(cached);
      setLoading(!hadCached);
      setIsUpdating(hadCached);
      try {
        const live = await activeSource.listDirectory(normalized);
        if (loadSeqRef.current !== seq) return null;
        const filtered = filterBrowsableCloudEntries(live);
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
          reportRefreshFailure(err, hadCached, explicitRefresh, () => {
            setErrorMsg(formatCloudError(err, tRef.current));
          });
        }
        return null;
      } finally {
        if (loadSeqRef.current === seq) {
          setLoading(false);
          setIsUpdating(false);
        }
      }
    },
    [onDirectoryNavigate, sourceProviderRef]
  );

  useEffect(
    () => () => {
      loadSeqRef.current += 1;
    },
    []
  );

  return {
    currentPath,
    entries,
    loading,
    isUpdating,
    errorMsg,
    setErrorMsg,
    entriesRef,
    loadDirectory,
    loadSeqRef,
  };
}

function updateCloudHistory(mode: 'push' | 'replace', sourceId: string, normalized: string) {
  if (typeof window === 'undefined') return;
  const method = mode === 'push' ? 'pushState' : 'replaceState';
  if (typeof window.history?.[method] !== 'function') return;
  const targetHash = formatCloudHashRoute(sourceId, normalized);
  if (window.location.hash === targetHash) return;
  const prevState =
    window.history.state && typeof window.history.state === 'object'
      ? (window.history.state as Record<string, unknown>)
      : {};
  window.history[method](
    { ...prevState, folioCloudSourceId: sourceId, folioCloudPath: normalized },
    '',
    targetHash
  );
}

export function isNotFoundCloudError(err: unknown): boolean {
  if (err instanceof CloudStorageError && err.code === 'NOT_FOUND') return true;
  if (err && typeof err === 'object' && 'status' in err) {
    return (err as { status?: number }).status === 404;
  }
  return false;
}

export function getParentCloudPath(rawPath: string): string {
  const norm = normalizeCachedDirectoryPath(rawPath);
  const slashIdx = norm.lastIndexOf('/');
  return slashIdx > 0 ? norm.slice(0, slashIdx) : '';
}

async function readDirectoryCache(sourceId: string, path: string) {
  try {
    const cached = await getCachedDirectoryListing(sourceId, path);
    return cached ? filterBrowsableCloudEntries(cached.entries) : null;
  } catch {
    return null;
  }
}

function reportRefreshFailure(
  err: unknown,
  hadCached: boolean,
  explicitRefresh: boolean,
  showError: () => void
) {
  console.error('[CloudBrowserView] Directory load failed:', err);
  if (!hadCached || explicitRefresh) showError();
}
