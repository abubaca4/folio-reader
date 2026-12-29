import type { CacheManager } from '@/storage/cacheManager';
import {
  deletePartialDownload,
  getPartialDownload,
  makePartialDownloadKey,
  makePartialDownloadOpfsKey,
  type PartialDownloadRecord,
  putPartialDownload,
} from '@/storage';
import { normalizeRelativePosixPath, type RangeDownloadResponse } from '@/storage/providers';
import { computePathHash } from '@/utils/pathHash';
import type { ResumableDownloadOptions } from '../resumableDownload';

interface RemoteVersion {
  size?: number;
  eTag?: string;
  rev?: string;
  mtime?: number;
}

function positive(value?: number): number | undefined {
  return value !== undefined && value > 0 ? value : undefined;
}

function knownMismatch<T>(first?: T, second?: T): boolean {
  return !!first && !!second && first !== second;
}

function isPartialCompatible(partial: PartialDownloadRecord, remote: RemoteVersion): boolean {
  return (
    !knownMismatch(positive(remote.size), positive(partial.totalSize)) &&
    !knownMismatch(remote.rev, partial.rev) &&
    !knownMismatch(remote.eTag, partial.etag) &&
    !knownMismatch(positive(remote.mtime), positive(partial.lastModified))
  );
}

export class DownloadCheckpoint {
  offset = 0;
  resumed = false;
  totalSize = 0;
  eTag?: string;
  rev?: string;
  lastModified?: number;

  constructor(
    private readonly options: ResumableDownloadOptions,
    private readonly accountId: string,
    readonly remotePath: string,
    private readonly key: string,
    readonly partOpfsKey: string
  ) {}

  async load(partial?: PartialDownloadRecord) {
    await this.guardSource();
    const { entry, sourceProvider, fileStore } = this.options;
    const liveMeta = await sourceProvider.getFileMeta(this.remotePath).catch(() => null);
    await this.guardSource();
    const remote = {
      size: liveMeta?.size ?? entry.size,
      eTag: liveMeta?.eTag ?? entry.eTag,
      mtime: liveMeta?.mtime ?? entry.mtime,
    };
    if (partial) {
      const part = await fileStore.getFile(this.partOpfsKey);
      const diskSize = part?.size ?? 0;
      if (diskSize > 0 && isPartialCompatible(partial, remote)) {
        this.offset = Math.min(partial.downloadedBytes, diskSize);
        this.resumed = this.offset > 0;
      } else {
        await this.discard();
        partial = undefined;
      }
    }
    this.applyInitialVersion(remote, partial);
  }

  private applyInitialVersion(remote: RemoteVersion, partial?: PartialDownloadRecord) {
    this.totalSize = positive(remote.size) || (this.resumed && partial ? partial.totalSize : 0);
    this.eTag = remote.eTag ?? partial?.etag;
    this.rev = partial?.rev;
    this.lastModified = positive(remote.mtime) ?? partial?.lastModified;
  }

  hasVersionMismatch(response: RangeDownloadResponse): boolean {
    return (
      this.offset > 0 &&
      (knownMismatch(response.totalSize, positive(this.totalSize)) ||
        knownMismatch(response.eTag, this.eTag) ||
        knownMismatch(response.rev, this.rev) ||
        knownMismatch(response.lastModified, this.lastModified))
    );
  }

  replaceVersion(response: RangeDownloadResponse) {
    this.totalSize = response.totalSize ?? this.totalSize;
    this.eTag = response.eTag;
    this.rev = response.rev;
    this.lastModified = response.lastModified;
  }

  updateVersion(response: RangeDownloadResponse) {
    this.totalSize = positive(response.totalSize) ?? this.totalSize;
    this.eTag = response.eTag ?? this.eTag;
    this.rev = response.rev ?? this.rev;
    this.lastModified = response.lastModified ?? this.lastModified;
  }

  async guardSource(stream?: ReadableStream<Uint8Array>) {
    if (this.options.validateSource?.() !== false) return;
    await stream?.cancel().catch(() => {});
    await this.discard();
    throw new DOMException('Cloud account changed', 'AbortError');
  }

  async clear() {
    await this.options.fileStore.deleteFile(this.partOpfsKey).catch(() => {});
    await deletePartialDownload(this.key).catch(() => {});
  }

  async discard() {
    await this.clear();
    this.offset = 0;
    this.resumed = false;
  }

  async commit(bytes: number) {
    const downloadedBytes = this.offset + bytes;
    const now = this.options.now ?? Date.now;
    if (downloadedBytes > 0) {
      await putPartialDownload({
        key: this.key,
        accountId: this.accountId,
        remotePath: this.remotePath,
        partOpfsKey: this.partOpfsKey,
        totalSize: this.totalSize,
        downloadedBytes,
        etag: this.eTag,
        rev: this.rev,
        lastModified: this.lastModified,
        updatedAt: now(),
      });
    }
    this.offset = downloadedBytes;
    this.emitProgress(downloadedBytes);
  }

  emitProgress(downloadedBytes: number) {
    const { totalSize, resumed } = this;
    const percent =
      totalSize > 0 ? Math.min(100, Math.round((downloadedBytes / totalSize) * 100)) : 0;
    this.options.onProgress?.({
      downloadedBytes,
      totalBytes: totalSize,
      percent,
      resuming: resumed,
    });
  }
}

export async function prepareDownloadCheckpoint(
  options: ResumableDownloadOptions,
  cache: CacheManager,
  accountId: string
): Promise<DownloadCheckpoint> {
  const remotePath = normalizeRelativePosixPath(options.entry.relativePath);
  const key = makePartialDownloadKey(accountId, remotePath);
  const defaultPartOpfsKey = options.sourceProvider.getAccountLabel
    ? `downloads/${await computePathHash(key)}.part`
    : makePartialDownloadOpfsKey(accountId, remotePath);
  await cache.purgeExpiredPartialDownloads().catch(() => 0);
  const partial = await getPartialDownload(accountId, remotePath);
  const checkpoint = new DownloadCheckpoint(
    options,
    accountId,
    remotePath,
    key,
    partial?.partOpfsKey ?? defaultPartOpfsKey
  );
  await checkpoint.load(partial);
  return checkpoint;
}
