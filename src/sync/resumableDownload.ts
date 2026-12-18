import { isQuotaExceededError } from '@/storage/cacheManager';
import type { LocalFileStore } from '@/platform/types';
import {
  CacheManager,
  CloudStorageError,
  deletePartialDownload,
  getPartialDownload,
  makePartialDownloadKey,
  makePartialDownloadOpfsKey,
  type PartialDownloadRecord,
  putPartialDownload,
} from '@/storage';
import {
  type BookSourceProvider,
  type CloudFileEntry,
  normalizeRelativePosixPath,
} from '@/storage/providers';
import { computePathHash } from '@/utils/pathHash';
import { MIN_RANGE_BYTES, writeAdaptiveRange } from './adaptiveDownloadRange';

import { blobToReadableStream, writeStreamChunkWithFallback } from './download/stream';
export { blobToReadableStream } from './download/stream';

export const CHUNKED_DOWNLOAD_THRESHOLD_BYTES = 256 * 1024;
export const TRANSIENT_RETRY_DELAYS_MS = [1000, 2000, 4000] as const;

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

export class DownloadInterruptedError extends CloudStorageError {
  readonly downloadedBytes: number;
  readonly totalSize: number;
  readonly percent: number;
  readonly causeError?: unknown;

  constructor(params: {
    providerType: string;
    downloadedBytes: number;
    totalSize: number;
    causeError?: unknown;
  }) {
    const pct =
      params.totalSize > 0
        ? Math.min(99, Math.round((params.downloadedBytes / params.totalSize) * 100))
        : 0;
    super({
      code: 'NETWORK_ERROR',
      providerType: params.providerType,
      message: `Download interrupted at ${pct}% (${params.downloadedBytes} / ${params.totalSize} bytes)`,
    });
    this.name = 'DownloadInterruptedError';
    this.downloadedBytes = params.downloadedBytes;
    this.totalSize = params.totalSize;
    this.percent = pct;
    this.causeError = params.causeError;
  }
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

function isAbortError(err: unknown): boolean {
  return err instanceof DOMException && err.name === 'AbortError';
}

export function isTransientDownloadError(err: unknown): boolean {
  if (isAbortError(err)) return false;
  if (err instanceof CloudStorageError) {
    if (
      err.code === 'AUTH_EXPIRED' ||
      err.code === 'MISSING_PERMISSIONS' ||
      err.code === 'NOT_FOUND' ||
      err.code === 'RANGE_NOT_SATISFIABLE' ||
      err.code === 'INVALID_PATH'
    ) {
      return false;
    }
    if (err.status && [408, 429, 502, 503, 504].includes(err.status)) {
      return true;
    }
    return (
      err.code === 'NETWORK_ERROR' || err.code === 'RATE_LIMITED' || err.code === 'SERVER_ERROR'
    );
  }
  if (err instanceof TypeError) return true;
  return err instanceof Error;
}

function isPartialCompatible(
  partial: PartialDownloadRecord,
  remote: { size?: number; eTag?: string; rev?: string; mtime?: number }
): boolean {
  if (
    remote.size &&
    remote.size > 0 &&
    partial.totalSize > 0 &&
    remote.size !== partial.totalSize
  ) {
    return false;
  }
  if (remote.rev && partial.rev && remote.rev !== partial.rev) {
    return false;
  }
  if (remote.eTag && partial.etag && remote.eTag !== partial.etag) {
    return false;
  }
  if (
    remote.mtime &&
    remote.mtime > 0 &&
    partial.lastModified &&
    partial.lastModified > 0 &&
    remote.mtime !== partial.lastModified
  ) {
    return false;
  }
  return true;
}

function isTransportFailure(err: unknown): boolean {
  return (
    err instanceof TypeError ||
    (err instanceof CloudStorageError &&
      (err.code === 'NETWORK_ERROR' || err.status === 408 || err.status === 504))
  );
}

async function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return;
  if (signal?.aborted) {
    throw new DOMException('Aborted', 'AbortError');
  }
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException('Aborted', 'AbortError'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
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
    () => downloadAttempt({ ...options, validateSource }, cache, accountId),
    {
      protectedPathHash: options.protectedPathHash,
      protectedPathHashes: options.protectedPathHashes,
    }
  );
}

async function downloadAttempt(
  options: ResumableDownloadOptions,
  cache: CacheManager,
  accountId: string
): Promise<ResumableDownloadResult> {
  const {
    sourceProvider,
    entry,
    finalOpfsKey,
    fileStore,
    signal,
    onProgress,
    chunkSizeBytes,
    monotonicNow = () => performance.now(),
    retryDelaysMs = TRANSIENT_RETRY_DELAYS_MS,
    now = () => Date.now(),
  } = options;

  const cleanRemotePath = normalizeRelativePosixPath(entry.relativePath);
  const partialKey = makePartialDownloadKey(accountId, cleanRemotePath);
  const defaultPartOpfsKey = sourceProvider.getAccountLabel
    ? `downloads/${await computePathHash(partialKey)}.part`
    : makePartialDownloadOpfsKey(accountId, cleanRemotePath);

  await cache.purgeExpiredPartialDownloads().catch(() => 0);

  let existingPartial = await getPartialDownload(accountId, cleanRemotePath);
  const partOpfsKey = existingPartial?.partOpfsKey ?? defaultPartOpfsKey;

  const guardSource = makeDownloadSourceGuard(options, partOpfsKey, partialKey);
  await guardSource();
  const liveMeta = await sourceProvider.getFileMeta(cleanRemotePath).catch(() => null);
  await guardSource();
  const refMeta = {
    size: liveMeta?.size ?? entry.size,
    eTag: liveMeta?.eTag ?? entry.eTag,
    mtime: liveMeta?.mtime ?? entry.mtime,
  };

  let offset = 0;
  let resumed = false;

  if (existingPartial) {
    const partBlob = await fileStore.getFile(partOpfsKey);
    const diskSize = partBlob?.size ?? 0;
    if (diskSize > 0 && isPartialCompatible(existingPartial, refMeta)) {
      offset = Math.min(existingPartial.downloadedBytes, diskSize);
      resumed = offset > 0;
    } else {
      await fileStore.deleteFile(partOpfsKey).catch(() => {});
      await deletePartialDownload(partialKey).catch(() => {});
      existingPartial = undefined;
    }
  }

  let totalSize =
    (refMeta.size && refMeta.size > 0 ? refMeta.size : 0) ||
    (resumed && existingPartial ? existingPartial.totalSize : 0);
  let expectedEtag = refMeta.eTag ?? existingPartial?.etag;
  let expectedRev = existingPartial?.rev;
  let expectedMtime =
    (refMeta.mtime && refMeta.mtime > 0 ? refMeta.mtime : undefined) ??
    existingPartial?.lastModified;

  const persistCheckpoint = async (bytesDone: number) => {
    await putPartialDownload({
      key: partialKey,
      accountId,
      remotePath: cleanRemotePath,
      partOpfsKey,
      totalSize,
      downloadedBytes: bytesDone,
      etag: expectedEtag,
      rev: expectedRev,
      lastModified: expectedMtime,
      updatedAt: now(),
    });
  };

  const emitProg = (bytesDone: number) => {
    const pct = totalSize > 0 ? Math.min(100, Math.round((bytesDone / totalSize) * 100)) : 0;
    onProgress?.({
      downloadedBytes: bytesDone,
      totalBytes: totalSize,
      percent: pct,
      resuming: resumed,
    });
  };

  const discardPartialState = async () => {
    await fileStore.deleteFile(partOpfsKey).catch(() => {});
    await deletePartialDownload(partialKey).catch(() => {});
    offset = 0;
    resumed = false;
  };

  const supportsRange = typeof sourceProvider.downloadFileRange === 'function';
  const chunkThresholdBytes = Math.min(
    CHUNKED_DOWNLOAD_THRESHOLD_BYTES,
    chunkSizeBytes ?? Infinity
  );
  let rangeSize = chunkSizeBytes ?? MIN_RANGE_BYTES;
  let restarts = 0;

  if (supportsRange && totalSize > 0 && (totalSize > chunkThresholdBytes || offset > 0)) {
    while (offset < totalSize) {
      let chunkSucceeded = false;
      let restartFromZeroNeeded = false;
      let lastErr: unknown;

      for (let attempt = 0; attempt <= retryDelaysMs.length; attempt++) {
        signal?.throwIfAborted();
        await guardSource();
        const requested = Math.min(rangeSize, totalSize - offset);
        const endByte = offset + requested - 1;
        try {
          const resp = await sourceProvider.downloadFileRange!(cleanRemotePath, {
            startByte: offset,
            endByte,
            signal,
          });

          await guardSource(resp.stream);
          const versionMismatch =
            offset > 0 &&
            ((resp.totalSize && totalSize > 0 && resp.totalSize !== totalSize) ||
              (resp.eTag && expectedEtag && resp.eTag !== expectedEtag) ||
              (resp.rev && expectedRev && resp.rev !== expectedRev) ||
              (resp.lastModified && expectedMtime && resp.lastModified !== expectedMtime));

          if (versionMismatch && resp.status !== 200) {
            await resp.stream.cancel().catch(() => {});
            await discardPartialState();
            if (restarts >= 1) {
              throw new CloudStorageError({
                code: 'CONFLICT',
                providerType: sourceProvider.providerType,
                message: 'File changed repeatedly during download',
              });
            }
            rangeSize = chunkSizeBytes ?? MIN_RANGE_BYTES;
            totalSize = resp.totalSize ?? totalSize;
            expectedEtag = resp.eTag;
            expectedRev = resp.rev;
            expectedMtime = resp.lastModified;
            restarts += 1;
            restartFromZeroNeeded = true;
            break;
          }

          if (resp.totalSize !== undefined && resp.totalSize > 0) {
            totalSize = resp.totalSize;
          }
          expectedEtag = resp.eTag ?? expectedEtag;
          expectedRev = resp.rev ?? expectedRev;
          expectedMtime = resp.lastModified ?? expectedMtime;

          // Server ignored Range header and sent full 200 OK payload -> reset to byte 0 cleanly
          const serverIgnoredRange = resp.status === 200 && offset > 0;
          if (serverIgnoredRange) await discardPartialState();

          if (
            resp.status === 206 &&
            resp.contentRangeStart !== undefined &&
            resp.contentRangeStart !== offset
          ) {
            await resp.stream.cancel().catch(() => {});
            throw new TypeError('Unexpected start of partial response');
          }

          let streamDelta = 0;
          const write = (stream: ReadableStream<Uint8Array>) =>
            writeStreamChunkWithFallback(fileStore, partOpfsKey, offset, stream, {
              truncate: offset === 0,
              onChunkBytes: (delta) => {
                streamDelta += delta;
                emitProg(offset + streamDelta);
              },
            });
          let written: number;
          if (resp.status === 206 && chunkSizeBytes === undefined) {
            const range = await writeAdaptiveRange(resp.stream, requested, monotonicNow, write);
            written = range.written;
            rangeSize = range.nextSize;
          } else {
            written = await write(resp.stream);
          }
          if (resp.status === 200) {
            if (totalSize > 0 && totalSize !== written)
              throw new TypeError('Incomplete full response');
            totalSize = written;
          } else if (written === 0) {
            throw new TypeError('Empty partial response');
          }
          await guardSource();
          const committed = offset + written;
          if (committed > 0) await persistCheckpoint(committed);
          offset = committed;
          emitProg(offset);
          chunkSucceeded = true;

          break;
        } catch (err) {
          await guardSource();
          lastErr = err;
          if (isAbortError(err)) throw err;
          if (
            err instanceof CloudStorageError &&
            err.code === 'RANGE_NOT_SATISFIABLE' &&
            offset > 0 &&
            restarts < 1
          ) {
            await discardPartialState();
            rangeSize = chunkSizeBytes ?? MIN_RANGE_BYTES;
            restarts += 1;
            restartFromZeroNeeded = true;
            break;
          }
          if (!isTransientDownloadError(err) || attempt >= retryDelaysMs.length) {
            break;
          }
          if (chunkSizeBytes === undefined && isTransportFailure(err)) {
            rangeSize = Math.max(MIN_RANGE_BYTES, Math.floor(requested / 4));
          }
          await sleepWithAbort(retryDelaysMs[attempt]!, signal);
        }
      }

      if (restartFromZeroNeeded) {
        continue;
      }

      if (!chunkSucceeded) {
        if (isQuotaExceededError(lastErr)) throw lastErr;
        if (offset > 0) {
          throw new DownloadInterruptedError({
            providerType: sourceProvider.providerType,
            downloadedBytes: offset,
            totalSize,
            causeError: lastErr,
          });
        }
        throw lastErr;
      }
    }
  } else {
    // Small or unknown size, or no Range support: stream the full response.
    let singleDone = false;
    let lastErr: unknown;
    for (let attempt = 0; attempt <= retryDelaysMs.length; attempt++) {
      signal?.throwIfAborted();
      await guardSource();
      try {
        const stream = supportsRange
          ? await (async () => {
              const resp = await sourceProvider.downloadFileRange!(cleanRemotePath, { signal });
              if (resp.totalSize && resp.totalSize > 0) totalSize = resp.totalSize;
              expectedEtag = resp.eTag ?? expectedEtag;
              expectedRev = resp.rev ?? expectedRev;
              expectedMtime = resp.lastModified ?? expectedMtime;
              return resp.stream;
            })()
          : await sourceProvider.downloadFileStream(cleanRemotePath, signal);

        await guardSource(stream);
        let streamDelta = 0;
        const written = await writeStreamChunkWithFallback(fileStore, partOpfsKey, 0, stream, {
          truncate: true,
          onChunkBytes: (delta) => {
            streamDelta += delta;
            emitProg(streamDelta);
          },
        });
        await guardSource();
        offset = written;
        if (totalSize === 0) totalSize = written;
        emitProg(offset);
        singleDone = true;
        break;
      } catch (err) {
        await guardSource();
        lastErr = err;
        if (isAbortError(err)) throw err;
        if (!isTransientDownloadError(err) || attempt >= retryDelaysMs.length) {
          break;
        }
        await sleepWithAbort(retryDelaysMs[attempt]!, signal);
      }
    }
    if (!singleDone) {
      throw lastErr;
    }
  }

  const totalBytes = await promoteCompletedDownload(options, {
    partOpfsKey,
    partialKey,
    offset,
    totalSize,
    guardSource,
  });
  return {
    opfsKey: finalOpfsKey,
    totalBytes,
    resumed,
    eTag: expectedEtag,
    rev: expectedRev,
    lastModified: expectedMtime,
  };
}

async function promoteCompletedDownload(
  options: ResumableDownloadOptions,
  {
    partOpfsKey,
    partialKey,
    offset,
    totalSize,
    guardSource,
  }: {
    partOpfsKey: string;
    partialKey: string;
    offset: number;
    totalSize: number;
    guardSource: () => Promise<void>;
  }
) {
  const { fileStore, finalOpfsKey, signal } = options;
  signal?.throwIfAborted();
  const finalPartBlob = await fileStore.getFile(partOpfsKey);
  if (!finalPartBlob || (totalSize > 0 && finalPartBlob.size !== totalSize)) {
    throw new DownloadInterruptedError({
      providerType: options.sourceProvider.providerType,
      downloadedBytes: finalPartBlob?.size ?? offset,
      totalSize,
    });
  }

  await guardSource();
  await fileStore.writeFromStream(finalOpfsKey, blobToReadableStream(finalPartBlob));

  await fileStore.deleteFile(partOpfsKey).catch(() => {});
  await deletePartialDownload(partialKey).catch(() => {});

  return finalPartBlob.size;
}

function makeDownloadSourceGuard(
  options: ResumableDownloadOptions,
  partKey: string,
  partialKey: string
) {
  return async (stream?: ReadableStream<Uint8Array>) => {
    if (options.validateSource?.() !== false) return;
    await stream?.cancel().catch(() => {});
    await options.fileStore.deleteFile(partKey).catch(() => {});
    await deletePartialDownload(partialKey).catch(() => {});
    throw new DOMException('Cloud account changed', 'AbortError');
  };
}
