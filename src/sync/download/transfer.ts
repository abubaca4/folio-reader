import { isQuotaExceededError, type CacheManager } from '@/storage/cacheManager';
import { CloudStorageError } from '@/storage/errors';
import type { RangeDownloadResponse } from '@/storage/providers';
import { MIN_RANGE_BYTES, writeAdaptiveRange } from '../adaptiveDownloadRange';
import type { ResumableDownloadOptions, ResumableDownloadResult } from '../resumableDownload';
import { prepareDownloadCheckpoint, type DownloadCheckpoint } from './checkpoint';
import {
  DownloadInterruptedError,
  isAbortError,
  isTransientDownloadError,
  isTransportFailure,
  sleepWithAbort,
} from './retry';
import { blobToReadableStream, writeStreamChunkWithFallback } from './stream';

const CHUNKED_DOWNLOAD_THRESHOLD_BYTES = 256 * 1024;
const TRANSIENT_RETRY_DELAYS_MS = [1000, 2000, 4000] as const;

export async function transferCloudFile(
  options: ResumableDownloadOptions,
  cache: CacheManager,
  accountId: string
): Promise<ResumableDownloadResult> {
  const checkpoint = await prepareDownloadCheckpoint(options, cache, accountId);
  const transfer = new CloudFileTransfer(options, checkpoint);
  return transfer.run();
}

class CloudFileTransfer {
  private rangeSize: number;
  private restarts = 0;
  private readonly retryDelays: readonly number[];
  private readonly monotonicNow: () => number;

  constructor(
    private readonly options: ResumableDownloadOptions,
    private readonly checkpoint: DownloadCheckpoint
  ) {
    this.rangeSize = options.chunkSizeBytes ?? MIN_RANGE_BYTES;
    this.retryDelays = options.retryDelaysMs ?? TRANSIENT_RETRY_DELAYS_MS;
    this.monotonicNow = options.monotonicNow ?? (() => performance.now());
  }

  async run(): Promise<ResumableDownloadResult> {
    const { checkpoint, options } = this;
    const threshold = Math.min(
      CHUNKED_DOWNLOAD_THRESHOLD_BYTES,
      options.chunkSizeBytes ?? Infinity
    );
    const supportsRange = typeof options.sourceProvider.downloadFileRange === 'function';
    if (
      supportsRange &&
      checkpoint.totalSize > 0 &&
      (checkpoint.totalSize > threshold || checkpoint.offset > 0)
    ) {
      while (checkpoint.offset < checkpoint.totalSize) await this.transferNextRange();
    } else {
      await this.transferWholeFile(supportsRange);
    }
    const totalBytes = await this.promoteCompletedDownload();
    return {
      opfsKey: options.finalOpfsKey,
      totalBytes,
      resumed: checkpoint.resumed,
      eTag: checkpoint.eTag,
      rev: checkpoint.rev,
      lastModified: checkpoint.lastModified,
    };
  }

  private async transferNextRange() {
    const { checkpoint, options } = this;
    let lastError: unknown;
    for (let attempt = 0; attempt <= this.retryDelays.length; attempt++) {
      options.signal?.throwIfAborted();
      await checkpoint.guardSource();
      const requested = Math.min(this.rangeSize, checkpoint.totalSize - checkpoint.offset);
      try {
        await this.requestRange(requested);
        return;
      } catch (err) {
        await checkpoint.guardSource();
        lastError = err;
        if (isAbortError(err)) throw err;
        if (this.shouldRestartAfterRangeError(err)) {
          await checkpoint.discard();
          this.resetRangeSize();
          return;
        }
        if (!this.canRetry(err, attempt)) break;
        this.shrinkRangeAfterTransportFailure(err, requested);
        await sleepWithAbort(this.retryDelays[attempt]!, options.signal);
      }
    }
    this.throwRangeError(lastError);
  }

  private async requestRange(requested: number) {
    const { checkpoint, options } = this;
    const response = await options.sourceProvider.downloadFileRange!(checkpoint.remotePath, {
      startByte: checkpoint.offset,
      endByte: checkpoint.offset + requested - 1,
      signal: options.signal,
    });

    await checkpoint.guardSource(response.stream);
    if (response.status !== 200 && checkpoint.hasVersionMismatch(response)) {
      await this.restartAfterVersionChange(response);
      return;
    }

    checkpoint.updateVersion(response);
    // A server can ignore Range and send a full response.
    if (response.status === 200 && checkpoint.offset > 0) await checkpoint.discard();
    await this.validateResponseStart(response);
    const written = await this.writeRange(response, requested);
    this.validateRangeLength(response, written);
    await checkpoint.guardSource();
    await checkpoint.commit(written);
  }

  private async restartAfterVersionChange(response: RangeDownloadResponse) {
    await response.stream.cancel().catch(() => {});
    await this.checkpoint.discard();
    if (this.restarts >= 1) {
      throw new CloudStorageError({
        code: 'CONFLICT',
        providerType: this.options.sourceProvider.providerType,
        message: 'File changed repeatedly during download',
      });
    }
    this.resetRangeSize();
    this.checkpoint.replaceVersion(response);
  }

  private resetRangeSize() {
    this.rangeSize = this.options.chunkSizeBytes ?? MIN_RANGE_BYTES;
    this.restarts += 1;
  }

  private shouldRestartAfterRangeError(err: unknown): boolean {
    return (
      err instanceof CloudStorageError &&
      err.code === 'RANGE_NOT_SATISFIABLE' &&
      this.checkpoint.offset > 0 &&
      this.restarts < 1
    );
  }

  private async validateResponseStart(response: RangeDownloadResponse) {
    if (
      response.status === 206 &&
      response.contentRangeStart !== undefined &&
      response.contentRangeStart !== this.checkpoint.offset
    ) {
      await response.stream.cancel().catch(() => {});
      throw new TypeError('Unexpected start of partial response');
    }
  }

  private validateRangeLength(response: RangeDownloadResponse, written: number) {
    const { checkpoint } = this;
    if (response.status === 200) {
      if (checkpoint.totalSize > 0 && checkpoint.totalSize !== written) {
        throw new TypeError('Incomplete full response');
      }
      checkpoint.totalSize = written;
    } else if (written === 0) {
      throw new TypeError('Empty partial response');
    }
  }

  private async writeRange(response: RangeDownloadResponse, requested: number) {
    const write = (stream: ReadableStream<Uint8Array>) =>
      this.write(stream, this.checkpoint.offset);
    if (response.status !== 206 || this.options.chunkSizeBytes !== undefined)
      return write(response.stream);
    const range = await writeAdaptiveRange(response.stream, requested, this.monotonicNow, write);
    this.rangeSize = range.nextSize;
    return range.written;
  }

  private write(stream: ReadableStream<Uint8Array>, offset: number) {
    const { checkpoint, options } = this;
    let streamDelta = 0;
    return writeStreamChunkWithFallback(options.fileStore, checkpoint.partOpfsKey, offset, stream, {
      truncate: offset === 0,
      onChunkBytes: (delta) => {
        streamDelta += delta;
        checkpoint.emitProgress(offset + streamDelta);
      },
    });
  }

  private canRetry(err: unknown, attempt: number): boolean {
    return isTransientDownloadError(err) && attempt < this.retryDelays.length;
  }

  private shrinkRangeAfterTransportFailure(err: unknown, requested: number) {
    if (this.options.chunkSizeBytes === undefined && isTransportFailure(err)) {
      this.rangeSize = Math.max(MIN_RANGE_BYTES, Math.floor(requested / 4));
    }
  }

  private throwRangeError(err: unknown): never {
    const { offset, totalSize } = this.checkpoint;
    if (isQuotaExceededError(err)) throw err;
    if (offset > 0) {
      throw new DownloadInterruptedError({
        providerType: this.options.sourceProvider.providerType,
        downloadedBytes: offset,
        totalSize,
        causeError: err,
      });
    }
    throw err;
  }

  private async transferWholeFile(supportsRange: boolean) {
    const { checkpoint, options } = this;
    let lastError: unknown;
    for (let attempt = 0; attempt <= this.retryDelays.length; attempt++) {
      options.signal?.throwIfAborted();
      await checkpoint.guardSource();
      try {
        const stream = await this.requestWholeFile(supportsRange);
        await checkpoint.guardSource(stream);
        const written = await this.write(stream, 0);
        await checkpoint.guardSource();
        checkpoint.offset = written;
        if (checkpoint.totalSize === 0) checkpoint.totalSize = written;
        checkpoint.emitProgress(written);
        return;
      } catch (err) {
        await checkpoint.guardSource();
        lastError = err;
        if (isAbortError(err)) throw err;
        if (!this.canRetry(err, attempt)) break;
        await sleepWithAbort(this.retryDelays[attempt]!, options.signal);
      }
    }
    throw lastError;
  }

  private async requestWholeFile(supportsRange: boolean) {
    const { checkpoint, options } = this;
    const { sourceProvider, signal } = options;
    if (!supportsRange) return sourceProvider.downloadFileStream(checkpoint.remotePath, signal);
    const response = await sourceProvider.downloadFileRange!(checkpoint.remotePath, { signal });
    checkpoint.updateVersion(response);
    return response.stream;
  }

  private async promoteCompletedDownload() {
    const { checkpoint, options } = this;
    const { fileStore, finalOpfsKey, signal, sourceProvider } = options;
    signal?.throwIfAborted();
    const finalPart = await fileStore.getFile(checkpoint.partOpfsKey);
    if (!finalPart || (checkpoint.totalSize > 0 && finalPart.size !== checkpoint.totalSize)) {
      throw new DownloadInterruptedError({
        providerType: sourceProvider.providerType,
        downloadedBytes: finalPart?.size ?? checkpoint.offset,
        totalSize: checkpoint.totalSize,
      });
    }
    await checkpoint.guardSource();
    await fileStore.writeFromStream(finalOpfsKey, blobToReadableStream(finalPart));
    await checkpoint.clear();
    return finalPart.size;
  }
}
