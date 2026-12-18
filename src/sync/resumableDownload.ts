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

async function readStreamToBytes(
  stream: ReadableStream<Uint8Array>,
  onDelta?: (deltaBytes: number) => void
): Promise<Uint8Array> {
  const reader = stream.getReader();
  const parts: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.byteLength > 0) {
        parts.push(new Uint8Array(value));
        total += value.byteLength;
        onDelta?.(value.byteLength);
      }
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let pos = 0;
  for (const part of parts) {
    merged.set(part, pos);
    pos += part.byteLength;
  }
  return merged;
}

async function writeStreamChunkWithFallback(
  fileStore: LocalFileStore,
  key: string,
  offset: number,
  stream: ReadableStream<Uint8Array>,
  options: { truncate?: boolean; onChunkBytes?: (delta: number) => void }
): Promise<number> {
  if (typeof fileStore.writeChunkAtOffset === 'function') {
    return fileStore.writeChunkAtOffset(key, offset, stream, options);
  }
  if (offset === 0 || options.truncate) {
    let previous = 0;
    return fileStore.writeFromStream(key, stream, (total) => {
      options.onChunkBytes?.(total - previous);
      previous = total;
    });
  }
  const incoming = await readStreamToBytes(stream, options.onChunkBytes);
  const safeOffset = options.truncate ? 0 : Math.max(0, offset);
  const existingBlob = safeOffset > 0 ? await fileStore.getFile(key) : null;
  const existingBytes = existingBlob
    ? new Uint8Array(await existingBlob.arrayBuffer())
    : new Uint8Array(0);
  const nextLen = Math.max(
    safeOffset > 0 ? existingBytes.byteLength : 0,
    safeOffset + incoming.byteLength
  );
  const nextBuf = new Uint8Array(nextLen);
  if (safeOffset > 0 && existingBytes.byteLength > 0) {
    nextBuf.set(existingBytes.subarray(0, Math.min(existingBytes.byteLength, safeOffset)), 0);
  }
  nextBuf.set(incoming, safeOffset);
  await fileStore.writeBytes(key, nextBuf);
  return incoming.byteLength;
}

export function blobToReadableStream(blob: Blob): ReadableStream<Uint8Array> {
  if (typeof blob.stream === 'function') {
    return blob.stream() as unknown as ReadableStream<Uint8Array>;
  }
  return new ReadableStream<Uint8Array>({
    async start(controller) {
      try {
        const buf = await blob.arrayBuffer();
        controller.enqueue(new Uint8Array(buf));
        controller.close();
      } catch (err) {
        controller.error(err);
      }
    },
  });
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
  return cache.runWithQuotaRecovery(() => downloadAttempt(options, cache), {
    protectedPathHash: options.protectedPathHash,
  });
}

async function downloadAttempt(
  options: ResumableDownloadOptions,
  cache: CacheManager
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
  const accountId = getCloudFileCacheSourceId(sourceProvider);
  const partialKey = makePartialDownloadKey(accountId, cleanRemotePath);
  const defaultPartOpfsKey = sourceProvider.getAccountLabel
    ? `downloads/${await computePathHash(partialKey)}.part`
    : makePartialDownloadOpfsKey(accountId, cleanRemotePath);

  await cache.purgeExpiredPartialDownloads().catch(() => 0);

  let existingPartial = await getPartialDownload(accountId, cleanRemotePath);
  const partOpfsKey = existingPartial?.partOpfsKey ?? defaultPartOpfsKey;

  const liveMeta = await sourceProvider.getFileMeta(cleanRemotePath).catch(() => null);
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
      if (signal?.aborted) {
        throw new DOMException('Aborted', 'AbortError');
      }

      let chunkSucceeded = false;
      let restartFromZeroNeeded = false;
      let lastErr: unknown;

      for (let attempt = 0; attempt <= retryDelaysMs.length; attempt++) {
        if (signal?.aborted) {
          throw new DOMException('Aborted', 'AbortError');
        }
        const requested = Math.min(rangeSize, totalSize - offset);
        const endByte = offset + requested - 1;
        try {
          const resp = await sourceProvider.downloadFileRange!(cleanRemotePath, {
            startByte: offset,
            endByte,
            signal,
          });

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
          const committed = offset + written;
          if (committed > 0) await persistCheckpoint(committed);
          offset = committed;
          emitProg(offset);
          chunkSucceeded = true;

          break;
        } catch (err) {
          lastErr = err;
          if (isAbortError(err)) {
            throw err;
          }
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
      if (signal?.aborted) {
        throw new DOMException('Aborted', 'AbortError');
      }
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

        let streamDelta = 0;
        const written = await writeStreamChunkWithFallback(fileStore, partOpfsKey, 0, stream, {
          truncate: true,
          onChunkBytes: (delta) => {
            streamDelta += delta;
            emitProg(streamDelta);
          },
        });
        offset = written;
        if (totalSize === 0) totalSize = written;
        emitProg(offset);
        singleDone = true;
        break;
      } catch (err) {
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

  const finalPartBlob = await fileStore.getFile(partOpfsKey);
  if (!finalPartBlob || (totalSize > 0 && finalPartBlob.size !== totalSize)) {
    throw new DownloadInterruptedError({
      providerType: sourceProvider.providerType,
      downloadedBytes: finalPartBlob?.size ?? offset,
      totalSize,
    });
  }

  await fileStore.writeFromStream(finalOpfsKey, blobToReadableStream(finalPartBlob));

  await fileStore.deleteFile(partOpfsKey).catch(() => {});
  await deletePartialDownload(partialKey).catch(() => {});

  return {
    opfsKey: finalOpfsKey,
    totalBytes: finalPartBlob.size,
    resumed,
    eTag: expectedEtag,
    rev: expectedRev,
    lastModified: expectedMtime,
  };
}
