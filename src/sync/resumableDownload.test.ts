// @vitest-environment happy-dom
import 'fake-indexeddb/auto';
import { Buffer } from 'node:buffer';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { h, render } from 'preact';
import {
  clearFolioDBDataForTests,
  CloudStorageError,
  getPartialDownload,
  IndexedDBFallbackFileStore,
  makePartialDownloadKey,
  PARTIAL_DOWNLOAD_MAX_AGE_MS,
  putPartialDownload,
  resetFolioDBForTests,
} from '@/storage';
import type { BookSourceProvider, CloudFileEntry, RangeDownloadOptions } from '@/storage/providers';
import { CloudBrowserView } from '@/components/library/CloudBrowserView';
import {
  downloadCloudFileResumable,
  DownloadInterruptedError,
  getCloudFileCacheSourceId,
} from './resumableDownload';

function bytesStream(data: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(data);
      controller.close();
    },
  });
}

describe('resumable chunked cloud downloads', () => {
  beforeEach(async () => {
    resetFolioDBForTests();
    const dbs = await indexedDB.databases();
    for (const info of dbs) {
      if (info.name) {
        await new Promise<void>((resolve, reject) => {
          const req = indexedDB.deleteDatabase(info.name!);
          req.onsuccess = () => resolve();
          req.onerror = () => reject(req.error);
          req.onblocked = () => resolve();
        });
      }
    }
    await clearFolioDBDataForTests();
  });

  it('removes a checkpoint when the account changes during a ranged transfer', async () => {
    let account = 'first';
    const { options } = adaptiveFixture(new Uint8Array(512), (bytes, start) => {
      if (start > 0) account = 'second';
      return bytesStream(bytes);
    });
    const { sourceProvider, entry, fileStore } = options;
    sourceProvider.getAccountLabel = () => account;
    const firstAccount = getCloudFileCacheSourceId(sourceProvider);
    await expect(
      downloadCloudFileResumable({
        ...options,
        chunkSizeBytes: 256,
      })
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(await getPartialDownload(firstAccount, entry.relativePath)).toBeUndefined();
    expect(await fileStore.listKeys()).toEqual([]);
  });

  function makePayload(size: number, seed = 17): Uint8Array {
    const buf = new Uint8Array(size);
    for (let i = 0; i < size; i++) {
      buf[i] = (i * 31 + (i >>> 8) + (i >>> 16) + seed) & 0xff;
    }
    return buf;
  }

  const KiB = 1024;
  const MiB = 1024 * KiB;
  const checkpointTime = 1_800_000_000_000;

  function timedBody(
    bytes: Uint8Array,
    onPull: (length: number) => void,
    chunkSize = bytes.length,
    onCancel?: () => void
  ) {
    let offset = 0;
    return new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          const chunk = bytes.subarray(offset, offset + chunkSize);
          onPull(chunk.length);
          controller.enqueue(chunk);
          offset += chunk.length;
          if (offset === bytes.length) controller.close();
        },
        cancel: onCancel,
      },
      { highWaterMark: 0 }
    ); // Advance body time only when the downloader actually reads.
  }

  function adaptiveFixture(
    payload: Uint8Array,
    body?: (
      bytes: Uint8Array,
      start: number,
      advance: (ms: number) => void
    ) => ReadableStream<Uint8Array> | Promise<ReadableStream<Uint8Array>>
  ) {
    const entry: CloudFileEntry = {
      id: 'adaptive',
      name: 'Adaptive.epub',
      relativePath: 'Books/Adaptive.epub',
      isFolder: false,
      size: payload.length,
      mtime: 10_000,
      eTag: 'v1',
    };
    const requests: Array<[number | undefined, number | undefined]> = [];
    let elapsed = 0;
    const advance = (ms: number) => {
      elapsed += ms;
    };
    const sourceProvider: BookSourceProvider = {
      sourceId: 'webdav:adaptive',
      providerType: 'webdav',
      displayName: 'Adaptive NAS',
      async isAuthenticated() {
        return true;
      },
      async authenticate() {},
      async logout() {},
      async listDirectory() {
        return [entry];
      },
      async getFileMeta() {
        return entry;
      },
      async downloadFileStream() {
        requests.push([undefined, undefined]);
        return bytesStream(payload);
      },
      async downloadFileRange(_path, options) {
        requests.push([options?.startByte, options?.endByte]);
        advance(10_000); // Header latency must not reduce the next range.
        const start = options?.startByte ?? 0;
        const end = options?.endByte ?? payload.length - 1;
        const bytes = payload.subarray(start, end + 1);
        return {
          status: options?.startByte === undefined ? 200 : 206,
          stream: body ? await body(bytes, start, advance) : timedBody(bytes, () => advance(10)),
          totalSize: payload.length,
          contentRangeStart: start,
          contentRangeEnd: end,
          eTag: entry.eTag,
        };
      },
    };
    const fileStore = new IndexedDBFallbackFileStore();
    const options = {
      sourceProvider,
      entry,
      fileStore,
      finalOpfsKey: 'adaptive-final',
      monotonicNow: () => elapsed,
      now: () => checkpointTime,
      retryDelaysMs: [],
    };
    async function checkFinalBytes() {
      const final = await fileStore.getFile(options.finalOpfsKey);
      expect(final?.size).toBe(payload.length);
      expect(Buffer.compare(new Uint8Array(await final!.arrayBuffer()), payload)).toBe(0);
    }
    return { options, requests, checkFinalBytes };
  }

  it.each([256 * KiB, 256 * KiB + 1])(
    'uses the single-transfer cutoff for %i bytes',
    async (size) => {
      const { options, requests, checkFinalBytes } = adaptiveFixture(makePayload(size));
      await downloadCloudFileResumable(options);
      expect(requests).toEqual(
        size === 256 * KiB
          ? [[undefined, undefined]]
          : [
              [0, 64 * KiB - 1],
              [64 * KiB, size - 1],
            ]
      );
      await checkFinalBytes();
    }
  );

  it('streams an unknown-size book in a single request', async () => {
    const { options, requests, checkFinalBytes } = adaptiveFixture(makePayload(MiB));
    options.entry.size = 0;
    await downloadCloudFileResumable(options);
    expect(requests).toEqual([[undefined, undefined]]);
    await checkFinalBytes();
  });

  it('keeps minimum-size ranges on a sustained slow link', async () => {
    const { options, requests, checkFinalBytes } = adaptiveFixture(
      makePayload(320 * KiB),
      (bytes, _start, advance) => timedBody(bytes, () => advance(1500), 16 * KiB)
    );
    await downloadCloudFileResumable(options);
    expect(requests.map(([start, end]) => end! - start! + 1)).toEqual(Array(5).fill(64 * KiB));
    await checkFinalBytes();
  });

  it('targets four seconds of body transfer, limiting growth to 4x and ranges to 16 MiB', async () => {
    const sizes = [64 * KiB, 128 * KiB, 512 * KiB, 2 * MiB, 8 * MiB, 16 * MiB, 17];
    const payload = makePayload(sizes.reduce((a, b) => a + b, 0));
    const { options, requests, checkFinalBytes } = adaptiveFixture(
      payload,
      (bytes, start, advance) => timedBody(bytes, () => advance(start === 0 ? 2000 : 10))
    );
    await downloadCloudFileResumable(options);
    let start = 0;
    const expected = sizes.map((size) => {
      const end = start + size - 1;
      const range = [start, end];
      start = end + 1;
      return range;
    });
    expect(requests).toEqual(expected);
    await checkFinalBytes();
  });

  it('retries a network TypeError at the committed offset with a quarter-size range', async () => {
    const payload = makePayload(2 * MiB);
    const committed = 320 * KiB;
    let failures = 0;
    const { options, requests, checkFinalBytes } = adaptiveFixture(
      payload,
      (bytes, start, advance) => {
        if (start === committed && failures < 3) {
          failures++;
          let sentPrefix = false;
          return new ReadableStream<Uint8Array>(
            {
              pull(controller) {
                if (sentPrefix) return controller.error(new TypeError('Connection lost'));
                controller.enqueue(bytes.subarray(0, KiB));
                sentPrefix = true;
              },
            },
            { highWaterMark: 0 }
          );
        }
        return timedBody(bytes, () => advance(10));
      }
    );
    await downloadCloudFileResumable({ ...options, retryDelaysMs: [0, 0, 0] });
    expect(requests.slice(2, 6)).toEqual([
      [committed, committed + MiB - 1],
      [committed, committed + 256 * KiB - 1],
      [committed, committed + 64 * KiB - 1],
      [committed, committed + 64 * KiB - 1],
    ]);
    await checkFinalBytes();
  });

  it('cancels a slow 206 tail and checkpoints the received prefix before requesting a smaller range', async () => {
    const slowStart = 64 * KiB + 256 * KiB + MiB + 4 * MiB;
    const payload = makePayload(slowStart + 16 * MiB);
    let delivered = 0;
    let bodyMs = 0;
    let canceled = false;
    let checkedCheckpoint = false;
    const { options, requests, checkFinalBytes } = adaptiveFixture(
      payload,
      async (bytes, start, advance) => {
        if (start === slowStart) {
          return timedBody(
            bytes,
            (length) => {
              delivered += length;
              bodyMs += 1500;
              advance(1500);
            },
            32 * KiB,
            () => {
              canceled = true;
            }
          );
        }
        if (start > slowStart && !checkedCheckpoint) {
          const partial = await getPartialDownload(
            options.sourceProvider.sourceId,
            options.entry.relativePath
          );
          expect(canceled).toBe(true);
          expect(bodyMs).toBeGreaterThan(4000);
          expect(start).toBe(slowStart + delivered);
          expect(start).toBeLessThan(slowStart + MiB);
          expect(bytes.length).toBeGreaterThanOrEqual(64 * KiB);
          expect(bytes.length).toBeLessThan(MiB);
          expect(partial).toMatchObject({ downloadedBytes: start, updatedAt: checkpointTime });
          const part = await options.fileStore.getFile(partial!.partOpfsKey);
          expect(
            Buffer.compare(new Uint8Array(await part!.arrayBuffer()), payload.subarray(0, start))
          ).toBe(0);
          checkedCheckpoint = true;
        }
        return timedBody(bytes, () => advance(10));
      }
    );
    await downloadCloudFileResumable(options);
    expect(requests[4]).toEqual([slowStart, slowStart + 16 * MiB - 1]);
    expect(checkedCheckpoint).toBe(true);
    await checkFinalBytes();
  });

  it('downloads multi-chunk 206 Partial Content slices in order, assembles exact bytes, and cleans up .part state', async () => {
    const fileStore = new IndexedDBFallbackFileStore();
    const payload = makePayload(5_500);
    const seenRanges: Array<[number | undefined, number | undefined]> = [];

    const provider: BookSourceProvider = {
      sourceId: 'webdav:chunks',
      providerType: 'webdav',
      displayName: 'Chunk NAS',
      async isAuthenticated() {
        return true;
      },
      async authenticate() {},
      async logout() {},
      async listDirectory() {
        return [];
      },
      async getFileMeta() {
        return {
          id: '1',
          name: 'LargeBook.epub',
          relativePath: 'Books/LargeBook.epub',
          isFolder: false,
          size: payload.byteLength,
          mtime: 10_000,
          eTag: '"etag-1"',
        };
      },
      async downloadFileStream() {
        throw new Error('Should use downloadFileRange');
      },
      async downloadFileRange(_relPath, options?: RangeDownloadOptions) {
        const start = options?.startByte ?? 0;
        const end = Math.min(options?.endByte ?? payload.byteLength - 1, payload.byteLength - 1);
        seenRanges.push([start, end]);
        return {
          stream: bytesStream(payload.slice(start, end + 1)),
          status: 206,
          contentRangeStart: start,
          contentRangeEnd: end,
          totalSize: payload.byteLength,
          eTag: '"etag-1"',
          lastModified: 10_000,
        };
      },
    };

    const res = await downloadCloudFileResumable({
      sourceProvider: provider,
      entry: {
        id: '1',
        name: 'LargeBook.epub',
        relativePath: 'Books/LargeBook.epub',
        isFolder: false,
        size: payload.byteLength,
        mtime: 10_000,
        eTag: '"etag-1"',
      },
      finalOpfsKey: 'raw_large_book',
      fileStore,
      chunkSizeBytes: 2000,
      retryDelaysMs: [0, 0, 0],
    });

    expect(seenRanges).toEqual([
      [0, 1999],
      [2000, 3999],
      [4000, 5499],
    ]);
    expect(res.totalBytes).toBe(payload.byteLength);
    expect(res.resumed).toBe(false);

    const stored = await fileStore.getFile('raw_large_book');
    expect(stored).not.toBeNull();
    expect(new Uint8Array(await stored!.arrayBuffer())).toEqual(payload);
    expect(await getPartialDownload('webdav:chunks', 'Books/LargeBook.epub')).toBeUndefined();
  });

  it('preserves .part bytes & checkpoint on mid-download failure, shows CloudBrowserView resume badge, and resumes from exact offset', async () => {
    const fileStore = new IndexedDBFallbackFileStore();
    const payload = makePayload(6_000, 41);
    let failSecondChunk = true;
    let accountLabel = 'dbid:resumeAccount';
    const seenRanges: number[] = [];

    const entry: CloudFileEntry = {
      id: '2',
      name: 'WarAndPeace.fb2',
      relativePath: 'Classics/WarAndPeace.fb2',
      isFolder: false,
      size: payload.byteLength,
      mtime: 20_000,
      eTag: '"etag-wp"',
    };

    const provider: BookSourceProvider = {
      sourceId: 'dropbox:resume-test',
      providerType: 'dropbox',
      displayName: 'Resume Dropbox',
      getAccountLabel: () => accountLabel,
      async isAuthenticated() {
        return true;
      },
      async authenticate() {},
      async logout() {},
      async listDirectory() {
        return [entry];
      },
      async getFileMeta() {
        return entry;
      },
      async downloadFileStream() {
        return bytesStream(payload);
      },
      async downloadFileRange(_relPath, options) {
        const start = options?.startByte ?? 0;
        seenRanges.push(start);
        if (failSecondChunk && start >= 2000) {
          throw new TypeError('Network dropped');
        }
        const end = Math.min(options?.endByte ?? payload.byteLength - 1, payload.byteLength - 1);
        return {
          stream: bytesStream(payload.slice(start, end + 1)),
          status: 206,
          contentRangeStart: start,
          contentRangeEnd: end,
          totalSize: payload.byteLength,
          eTag: '"etag-wp"',
          rev: 'rev-wp-1',
          lastModified: 20_000,
        };
      },
    };

    await expect(
      downloadCloudFileResumable({
        sourceProvider: provider,
        entry,
        finalOpfsKey: 'raw_wp_final',
        fileStore,
        chunkSizeBytes: 2000,
        retryDelaysMs: [0, 0, 0],
      })
    ).rejects.toMatchObject({
      name: 'DownloadInterruptedError',
      downloadedBytes: 2000,
      totalSize: 6000,
      percent: 33,
    } satisfies Partial<DownloadInterruptedError>);

    // Verify 1 initial + 3 retries attempted for chunk at offset 2000
    expect(seenRanges).toEqual([0, 2000, 2000, 2000, 2000]);

    const originalCacheId = getCloudFileCacheSourceId(provider);
    const partial = await getPartialDownload(originalCacheId, entry.relativePath);
    expect(partial?.downloadedBytes).toBe(2000);
    expect(partial?.etag).toBe('"etag-wp"');
    expect((await fileStore.getFile(partial!.partOpfsKey))?.size).toBe(2000);

    // CloudBrowserView renders subtle Resume 33% badge for interrupted download
    const host = document.createElement('div');
    document.body.appendChild(host);
    try {
      render(
        h(CloudBrowserView, {
          sourceProvider: provider,
          cachedBooks: [],
          progressIndex: [],
          busy: false,
          onBack: () => {},
          onOpenCloudBook: () => {},
          onCacheOrPinCloudBook: () => {},
        }),
        host
      );
      await vi.waitFor(() => {
        const badge = host.querySelector('[data-testid="cloud-resume-WarAndPeace.fb2"]');
        expect(badge?.textContent).toContain('33%');
      });
    } finally {
      render(null, host);
      host.remove();
    }

    failSecondChunk = false;
    accountLabel = 'dbid:anotherAccount';
    seenRanges.length = 0;
    const other = await downloadCloudFileResumable({
      sourceProvider: provider,
      entry,
      finalOpfsKey: 'raw_other_final',
      fileStore,
      chunkSizeBytes: 2000,
      retryDelaysMs: [0, 0, 0],
    });
    expect(other.resumed).toBe(false);
    expect(seenRanges).toEqual([0, 2000, 4000]);
    expect(await getPartialDownload(originalCacheId, entry.relativePath)).toEqual(partial);

    // Return to the original account and resume from its checkpoint.
    accountLabel = 'dbid:resumeAccount';
    seenRanges.length = 0;
    const resumed = await downloadCloudFileResumable({
      sourceProvider: provider,
      entry,
      finalOpfsKey: 'raw_wp_final',
      fileStore,
      chunkSizeBytes: 2000,
      retryDelaysMs: [0, 0, 0],
    });
    expect(resumed.resumed).toBe(true);
    expect(seenRanges).toEqual([2000, 4000]);
    const finalBlob = await fileStore.getFile('raw_wp_final');
    expect(new Uint8Array(await finalBlob!.arrayBuffer())).toEqual(payload);
  });

  it('restarts cleanly from byte 0 when server ETag/mtime changed or server responds 416', async () => {
    const fileStore = new IndexedDBFallbackFileStore();
    const oldPart = makePayload(2000, 1);
    const newPayload = makePayload(4500, 99);

    const partKey = 'downloads/changed_book.part';
    await fileStore.writeBytes(partKey, oldPart);
    await putPartialDownload({
      key: makePartialDownloadKey('webdav:chg', 'Changed.epub'),
      accountId: 'webdav:chg',
      remotePath: 'Changed.epub',
      partOpfsKey: partKey,
      totalSize: 4500,
      downloadedBytes: 2000,
      etag: '"etag-old"',
      lastModified: 10_000,
      updatedAt: Date.now(),
    });

    const requestedStarts: number[] = [];
    const changedProvider: BookSourceProvider = {
      sourceId: 'webdav:chg',
      providerType: 'webdav',
      displayName: 'Changed NAS',
      async isAuthenticated() {
        return true;
      },
      async authenticate() {},
      async logout() {},
      async listDirectory() {
        return [];
      },
      async getFileMeta() {
        return {
          id: '1',
          name: 'Changed.epub',
          relativePath: 'Changed.epub',
          isFolder: false,
          size: newPayload.byteLength,
          mtime: 99_999,
          eTag: '"etag-NEW"',
        };
      },
      async downloadFileStream() {
        return bytesStream(newPayload);
      },
      async downloadFileRange(_p, options) {
        const start = options?.startByte ?? 0;
        requestedStarts.push(start);
        const end = Math.min(
          options?.endByte ?? newPayload.byteLength - 1,
          newPayload.byteLength - 1
        );
        return {
          stream: bytesStream(newPayload.slice(start, end + 1)),
          status: 206,
          contentRangeStart: start,
          contentRangeEnd: end,
          totalSize: newPayload.byteLength,
          eTag: '"etag-NEW"',
          lastModified: 99_999,
        };
      },
    };

    await downloadCloudFileResumable({
      sourceProvider: changedProvider,
      entry: {
        id: '1',
        name: 'Changed.epub',
        relativePath: 'Changed.epub',
        isFolder: false,
        size: newPayload.byteLength,
        mtime: 99_999,
        eTag: '"etag-NEW"',
      },
      finalOpfsKey: 'raw_changed_final',
      fileStore,
      chunkSizeBytes: 2500,
      retryDelaysMs: [0],
    });

    expect(requestedStarts).toEqual([0, 2500]);
    const final1 = await fileStore.getFile('raw_changed_final');
    expect(new Uint8Array(await final1!.arrayBuffer())).toEqual(newPayload);

    // Also test HTTP 416 Range Not Satisfiable mid-resume triggering restart from byte 0
    await fileStore.writeBytes('downloads/r416.part', oldPart);
    await putPartialDownload({
      key: makePartialDownloadKey('webdav:r416', 'Book416.epub'),
      accountId: 'webdav:r416',
      remotePath: 'Book416.epub',
      partOpfsKey: 'downloads/r416.part',
      totalSize: newPayload.byteLength,
      downloadedBytes: 2000,
      etag: '"same"',
      lastModified: 5000,
      updatedAt: Date.now(),
    });
    const r416Starts: number[] = [];
    const r416Provider: BookSourceProvider = {
      ...changedProvider,
      sourceId: 'webdav:r416',
      async getFileMeta() {
        return {
          id: '2',
          name: 'Book416.epub',
          relativePath: 'Book416.epub',
          isFolder: false,
          size: newPayload.byteLength,
          mtime: 5000,
          eTag: '"same"',
        };
      },
      async downloadFileRange(_p, options) {
        const start = options?.startByte ?? 0;
        r416Starts.push(start);
        if (start === 2000) {
          throw new CloudStorageError({
            code: 'RANGE_NOT_SATISFIABLE',
            providerType: 'webdav',
            status: 416,
          });
        }
        const end = Math.min(
          options?.endByte ?? newPayload.byteLength - 1,
          newPayload.byteLength - 1
        );
        return {
          stream: bytesStream(newPayload.slice(start, end + 1)),
          status: 206,
          contentRangeStart: start,
          contentRangeEnd: end,
          totalSize: newPayload.byteLength,
          eTag: '"same"',
          lastModified: 5000,
        };
      },
    };
    await downloadCloudFileResumable({
      sourceProvider: r416Provider,
      entry: {
        id: '2',
        name: 'Book416.epub',
        relativePath: 'Book416.epub',
        isFolder: false,
        size: newPayload.byteLength,
        mtime: 5000,
        eTag: '"same"',
      },
      finalOpfsKey: 'raw_416_final',
      fileStore,
      chunkSizeBytes: 3000,
      retryDelaysMs: [0],
    });
    expect(r416Starts).toEqual([2000, 0, 3000]);
    const final416 = await fileStore.getFile('raw_416_final');
    expect(new Uint8Array(await final416!.arrayBuffer())).toEqual(newPayload);
  });

  it('falls back gracefully when server responds 200 OK instead of 206 Partial Content and purges stale (>7d) .part checkpoints', async () => {
    const fileStore = new IndexedDBFallbackFileStore();
    const staleNow = 100_000_000_000;
    const stalePartKey = 'downloads/stale_7d.part';
    await fileStore.writeBytes(stalePartKey, new Uint8Array([1, 2, 3]));
    await putPartialDownload({
      key: makePartialDownloadKey('webdav:old', 'OldBook.fb2'),
      accountId: 'webdav:old',
      remotePath: 'OldBook.fb2',
      partOpfsKey: stalePartKey,
      totalSize: 1000,
      downloadedBytes: 3,
      updatedAt: staleNow - PARTIAL_DOWNLOAD_MAX_AGE_MS - 10_000,
    });

    const fullPayload = makePayload(3200, 77);
    const partialOkProvider: BookSourceProvider = {
      sourceId: 'webdav:200',
      providerType: 'webdav',
      displayName: 'No-Range Server',
      async isAuthenticated() {
        return true;
      },
      async authenticate() {},
      async logout() {},
      async listDirectory() {
        return [];
      },
      async getFileMeta() {
        return {
          id: '3',
          name: 'Full200.fb2',
          relativePath: 'Full200.fb2',
          isFolder: false,
          size: fullPayload.byteLength,
          mtime: 1000,
        };
      },
      async downloadFileStream() {
        return bytesStream(fullPayload);
      },
      async downloadFileRange() {
        // Ignores Range and returns full 200 OK body in one response
        return {
          stream: bytesStream(fullPayload),
          status: 200,
          totalSize: fullPayload.byteLength,
        };
      },
    };

    // Existing checkpoint triggers a resume attempt, server returns 200 OK -> replaces cleanly from byte 0
    await fileStore.writeBytes('downloads/full200.part', makePayload(500, 2));
    await putPartialDownload({
      key: makePartialDownloadKey('webdav:200', 'Full200.fb2'),
      accountId: 'webdav:200',
      remotePath: 'Full200.fb2',
      partOpfsKey: 'downloads/full200.part',
      totalSize: fullPayload.byteLength,
      downloadedBytes: 500,
      updatedAt: staleNow - 1000,
    });

    await downloadCloudFileResumable({
      sourceProvider: partialOkProvider,
      entry: {
        id: '3',
        name: 'Full200.fb2',
        relativePath: 'Full200.fb2',
        isFolder: false,
        size: fullPayload.byteLength,
        mtime: 1000,
      },
      finalOpfsKey: 'raw_200_final',
      fileStore,
      chunkSizeBytes: 1000,
      now: () => staleNow,
    });

    const assembled = await fileStore.getFile('raw_200_final');
    expect(new Uint8Array(await assembled!.arrayBuffer())).toEqual(fullPayload);
    // Stale >7d entry and its .part file were automatically purged
    expect(await getPartialDownload('webdav:old', 'OldBook.fb2')).toBeUndefined();
    expect(await fileStore.getFile(stalePartKey)).toBeNull();
  });
});
