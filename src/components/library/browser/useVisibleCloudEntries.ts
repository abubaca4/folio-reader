import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { useCloudDirectory } from './useCloudDirectory';
import type { useCloudBrowserSearch } from './useCloudBrowserSearch';
import { sortCloudEntries, type useCloudDisplayPreferences } from './cloudDisplayPreferences';

const CLOUD_LIST_RENDER_BATCH_SIZE = 60;
export function useVisibleCloudEntries({
  directory,
  search,
  prefs,
  sourceId,
  initialPath,
}: {
  directory: ReturnType<typeof useCloudDirectory>;
  search: ReturnType<typeof useCloudBrowserSearch>;
  prefs: ReturnType<typeof useCloudDisplayPreferences>;
  sourceId: string;
  initialPath: string;
}) {
  const { entries, currentPath, loadDirectory } = directory;
  const { searchQuery, searchByMetadata, workerSearchResults } = search;
  const { viewMode, sortState } = prefs;
  const [visibleCount, setVisibleCount] = useState(CLOUD_LIST_RENDER_BATCH_SIZE);
  const loadMoreSentinelRef = useRef<HTMLDivElement>(null);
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
  }, [searchQuery, searchByMetadata, currentPath, sourceId, viewMode, initialPath, loadDirectory]);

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

  return { isSearchActive, displayedEntries, visibleEntries, hasMoreEntries, loadMoreSentinelRef };
}
