import {
  evictDirectoryCachePrefix,
  filterBrowsableCloudEntries,
  listCachedDirectoriesForAccount,
  normalizeCachedDirectoryPath,
  putCachedDirectoryListing,
  type CachedDirectoryRecord,
} from '@/storage';
import { type BookSourceProvider, type CloudFileEntry } from '@/storage/providers';
import type { Dispatch, StateUpdater } from 'preact/hooks';
import { isNotFoundCloudError } from '../useCloudDirectory';

export const SEARCH_CACHE_TTL_MS = 5 * 60 * 1000;
const SEARCH_BFS_CONCURRENCY = 5;
export function isWithinPrefix(candidatePath: string, prefixPath: string): boolean {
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

interface FolderQueueItem {
  relativePath: string;
  eTag?: string;
  mtime?: number;
}
function makeFolderQueue(currentPath: string) {
  const queuedSet = new Set<string>([currentPath.toLowerCase()]);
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
  return { queue, enqueueFolders };
}

export async function crawlCloudSubfolders({
  sourceProviderRef,
  controller,
  entriesRef,
  currentPath,
  bypassTtl,
  setSubfolderSearchProgress,
  setCrawlDiscoveredEntries,
}: {
  sourceProviderRef: { current: BookSourceProvider };
  controller: AbortController;
  entriesRef: { current: CloudFileEntry[] | null };
  currentPath: string;
  bypassTtl: boolean;
  setSubfolderSearchProgress: Dispatch<StateUpdater<{ done: number; total: number } | null>>;
  setCrawlDiscoveredEntries: Dispatch<StateUpdater<CloudFileEntry[]>>;
}) {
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

  const { queue, enqueueFolders } = makeFolderQueue(currentPath);
  const rootEntries = entriesRef.current ?? cacheMap.get(currentPath.toLowerCase())?.entries ?? [];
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
        const filtered = filterBrowsableCloudEntries(live);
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
}
