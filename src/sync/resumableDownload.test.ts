// @vitest-environment happy-dom
import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it } from 'vitest';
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

  function makePayload(size: number, seed = 17): Uint8Array {
    const buf = new Uint8Array(size);
    for (let i = 0; i < size; i++) {
      buf[i] = (i * 31 + seed) & 0xff;
    }
    return buf;
  }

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

    const partial = await getPartialDownload('dropbox:resume-test', 'Classics/WarAndPeace.fb2');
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
      await new Promise((r) => setTimeout(r, 60));
      const badge = host.querySelector('[data-testid="cloud-resume-WarAndPeace.fb2"]');
      expect(badge?.textContent).toContain('33%');
    } finally {
      render(null, host);
      host.remove();
    }

    // Reconnect and resume: starts cleanly from offset 2000 without re-fetching 0..1999
    failSecondChunk = false;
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
        const end = Math.min(options?.endByte ?? newPayload.byteLength - 1, newPayload.byteLength - 1);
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
        const end = Math.min(options?.endByte ?? newPayload.byteLength - 1, newPayload.byteLength - 1);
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
