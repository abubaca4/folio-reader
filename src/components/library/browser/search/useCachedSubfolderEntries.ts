import { useEffect, useState } from 'preact/hooks';
import { filterBrowsableCloudEntries, listCachedDirectoriesForAccount } from '@/storage';
import type { CloudFileEntry } from '@/storage/providers';
import type { useCloudDirectory } from '../useCloudDirectory';
import { isWithinPrefix } from './crawlCloudSubfolders';

export function useCachedSubfolderEntries({
  sourceId,
  initialPath,
  loadDirectory,
  searchQuery,
  effectiveMetadataMode,
  currentPath,
  entries,
}: {
  sourceId: string;
  initialPath: string;
  loadDirectory: ReturnType<typeof useCloudDirectory>['loadDirectory'];
  searchQuery: string;
  effectiveMetadataMode: boolean;
  currentPath: string;
  entries: CloudFileEntry[] | null;
}) {
  const [cachedSubfolderEntries, setCachedSubfolderEntries] = useState<CloudFileEntry[]>([]);
  useEffect(() => {
    setCachedSubfolderEntries([]);
  }, [sourceId, initialPath, loadDirectory]);

  // Keep snapshot of locally cached directories under currentPath while searching filenames
  useEffect(() => {
    if (!searchQuery.trim() || effectiveMetadataMode) return;
    let active = true;
    void listCachedDirectoriesForAccount(sourceId)
      .then((records) => {
        if (!active) return;
        const flat: CloudFileEntry[] = [];
        for (const rec of records) {
          if (isWithinPrefix(rec.normalizedPath, currentPath)) {
            flat.push(...rec.entries);
          }
        }
        setCachedSubfolderEntries(filterBrowsableCloudEntries(flat));
      })
      .catch(() => {
        if (active) setCachedSubfolderEntries([]);
      });
    return () => {
      active = false;
    };
  }, [searchQuery, effectiveMetadataMode, currentPath, sourceId, entries]);

  return cachedSubfolderEntries;
}
