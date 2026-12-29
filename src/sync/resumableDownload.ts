import type { LocalFileStore } from '@/platform/types';
import { CacheManager } from '@/storage/cacheManager';
import type { BookSourceProvider, CloudFileEntry } from '@/storage/providers';
import { transferCloudFile } from './download/transfer';

export { DownloadInterruptedError } from './download/retry';
export { blobToReadableStream } from './download/stream';

const unidentifiedSourceKeys = new WeakMap<BookSourceProvider, string>();

/** Existing local connection IDs can outlive their credentials. */
export function getCloudFileCacheSourceId(provider: BookSourceProvider): string {
  if (!provider.getAccountLabel) return provider.sourceId;
  const accountLabel = provider.getAccountLabel();
  if (accountLabel) {
    if (
      provider.providerType !== 'webdav' &&
      provider.sourceId === `${provider.providerType}:${accountLabel}` &&
      !/[\\/]|::/.test(provider.sourceId)
    ) {
      return provider.sourceId;
    }
    return `${provider.sourceId}@${encodeURIComponent(accountLabel)}`;
  }
  let key = unidentifiedSourceKeys.get(provider);
  if (!key) {
    // Keep credentials without an account ID isolated from earlier sessions.
    key = `${provider.sourceId}@unidentified:${crypto.randomUUID()}`;
    unidentifiedSourceKeys.set(provider, key);
  }
  return key;
}

export interface DownloadProgressInfo {
  downloadedBytes: number;
  totalBytes: number;
  percent: number;
  resuming: boolean;
}

export interface ResumableDownloadOptions {
  protectedPathHash?: string;
  protectedPathHashes?: readonly string[];
  validateSource?: () => boolean;
  sourceProvider: BookSourceProvider;
  entry: CloudFileEntry;
  finalOpfsKey: string;
  fileStore: LocalFileStore;
  signal?: AbortSignal;
  onProgress?: (info: DownloadProgressInfo) => void;
  /** Explicit fixed-size override; by default each download adapts independently. */
  chunkSizeBytes?: number;
  monotonicNow?: () => number;
  retryDelaysMs?: readonly number[];
  now?: () => number;
}

export interface ResumableDownloadResult {
  opfsKey: string;
  totalBytes: number;
  resumed: boolean;
  eTag?: string;
  rev?: string;
  lastModified?: number;
}

/**
 * Downloads a cloud book in adaptive HTTP `Range` slices into an OPFS `.part` file
 * with IndexedDB `partialDownloads` checkpoints, `etag`/`rev`/`lastModified` resume validation,
 * `200 OK` fallback & `416` recovery, exponential backoff retries, and clean `.part` promotion.
 */
export async function downloadCloudFileResumable(
  options: ResumableDownloadOptions
): Promise<ResumableDownloadResult> {
  const cache = new CacheManager(options.fileStore);
  const accountId = getCloudFileCacheSourceId(options.sourceProvider);
  const validateSource = () =>
    accountId === getCloudFileCacheSourceId(options.sourceProvider) &&
    options.validateSource?.() !== false;
  return cache.runWithQuotaRecovery(
    () => transferCloudFile({ ...options, validateSource }, cache, accountId),
    {
      protectedPathHash: options.protectedPathHash,
      protectedPathHashes: options.protectedPathHashes,
    }
  );
}
