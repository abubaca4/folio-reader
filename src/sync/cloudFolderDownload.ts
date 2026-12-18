import { inferBookFormatFromFileName } from '@/parsers/registry';
import { normalizeCachedDirectoryPath } from '@/storage/db';
import { isQuotaExceededError } from '@/storage/cacheManager';
import type { BookSourceProvider, CloudFileEntry } from '@/storage/providers';
import { getCloudFileCacheSourceId } from './resumableDownload';

export async function listCloudFolderBooks(
  provider: BookSourceProvider,
  root: string,
  includeSubfolders: boolean,
  signal: AbortSignal
) {
  const account = getCloudFileCacheSourceId(provider);
  const validateAccount = () => account === getCloudFileCacheSourceId(provider);
  const directories = [normalizeCachedDirectoryPath(root)];
  const visited = new Set(directories);
  const books = new Map<string, CloudFileEntry>();
  for (const directory of directories) {
    signal.throwIfAborted();
    const entries = await provider.listDirectory(directory);
    signal.throwIfAborted();
    if (!validateAccount()) throw new DOMException('Cloud account changed', 'AbortError');
    for (const entry of entries) {
      const path = normalizeCachedDirectoryPath(entry.relativePath);
      const parent = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '';
      if (!path || path === directory || parent !== directory) continue;
      if (entry.isFolder) {
        if (visited.has(path)) continue;
        visited.add(path);
        if (includeSubfolders) directories.push(path);
      } else if (inferBookFormatFromFileName(entry.name) || /\.zip$/i.test(entry.name)) {
        books.set(path, { ...entry, relativePath: path });
      }
    }
  }
  return { hasSubfolders: visited.size > 1, entries: [...books.values()], validateAccount };
}

type FolderOutcome = 'downloaded' | 'cached' | 'manual' | 'failed';

export interface FolderDownloadResult {
  downloaded: number;
  cached: number;
  manual: CloudFileEntry[];
  failed: CloudFileEntry[];
  remaining: CloudFileEntry[];
  stopped?: 'quota' | 'cancelled';
}

export async function downloadCloudFolderBooks(
  entries: CloudFileEntry[],
  cacheBook: (entry: CloudFileEntry) => Promise<'downloaded' | 'cached'>,
  onProgress: (entry: CloudFileEntry, index: number) => void,
  signal: AbortSignal
): Promise<FolderDownloadResult> {
  const result: FolderDownloadResult = {
    downloaded: 0,
    cached: 0,
    manual: [],
    failed: [],
    remaining: [],
  };
  for (const [index, entry] of entries.entries()) {
    let outcome: FolderOutcome;
    try {
      signal.throwIfAborted();
      onProgress(entry, index);
      outcome = await cacheBook(entry);
    } catch (error) {
      if (signal.aborted || isQuotaExceededError(error)) {
        result.stopped = signal.aborted ? 'cancelled' : 'quota';
        result.remaining = entries.slice(index);
        break;
      }
      outcome =
        error instanceof Error && error.message.includes('ManualBookOpenRequired')
          ? 'manual'
          : 'failed';
    }
    if (outcome === 'downloaded' || outcome === 'cached') result[outcome]++;
    else result[outcome].push(entry);
  }
  return result;
}
