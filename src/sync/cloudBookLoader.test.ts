import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { setPlatformFileStore } from '@/platform';
import type { LocalFileStore } from '@/platform/types';
import {
  clearFolioDBDataForTests,
  getBookMetadata,
  getBookState,
  getPersistedProgressIndex,
  putBookState,
  resetFolioDBForTests,
} from '@/storage';
import type { BookSourceProvider, CloudFileEntry } from '@/storage/providers';
import {
  hasRemoteBookVersionChanged,
  openOrCacheCloudBook,
  refreshCachedCloudBookFromFile,
} from './cloudBookLoader';

function createMemoryFileStore(): LocalFileStore {
  const files = new Map<string, Uint8Array>();
  return {
    async writeFromStream(key, stream) {
      const reader = stream.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          chunks.push(new Uint8Array(value));
          total += value.byteLength;
        }
      }
      const merged = new Uint8Array(total);
      let offset = 0;
      for (const c of chunks) {
        merged.set(c, offset);
        offset += c.byteLength;
      }
      files.set(key, merged);
      return total;
    },
    async writeBytes(key, data) {
      files.set(key, new Uint8Array(data));
    },
    async getFile(key) {
      const val = files.get(key);
      if (!val) return null;
      const copy = new Uint8Array(val.byteLength);
      copy.set(val);
      return new Blob([copy.buffer]);
    },
    async exists(key) {
      return files.has(key);
    },
    async getSize(key) {
      return files.get(key)?.byteLength ?? 0;
    },
    async deleteFile(key) {
      files.delete(key);
    },
    async listKeys() {
      return Array.from(files.keys());
    },
  };
}

function makeFb2Doc(chapters: Array<{ title: string; body: string }>): string {
  const sections = chapters
    .map(
      (ch) => `<section><title><p>${ch.title}</p></title><p>${ch.body}</p></section>`
    )
    .join('\n');
  return `<?xml version="1.0" encoding="utf-8"?>
<FictionBook xmlns="http://www.gfib2.org/ns/1.0">
  <description>
    <title-info>
      <author><first-name>Test</first-name><last-name>Author</last-name></author>
      <book-title>Evolving Novel</book-title>
      <lang>en</lang>
    </title-info>
  </description>
  <body>
${sections}
  </body>
</FictionBook>`;
}

describe('cloudBookLoader remote version tracking & cache refresh', () => {
  beforeEach(async () => {
    setPlatformFileStore(createMemoryFileStore());
    await clearFolioDBDataForTests();
    resetFolioDBForTests();
  });

  afterEach(async () => {
    await clearFolioDBDataForTests();
    resetFolioDBForTests();
  });

  it('detects remote file version changes across etag/rev, size, and mtime', () => {
    const local = {
      remoteEtag: 'etag-1',
      remoteRev: 'rev-1',
      remoteSize: 1000,
      remoteMtime: 5000,
      remoteLastModified: 5000,
    };
    expect(hasRemoteBookVersionChanged(local, { eTag: 'etag-1', size: 1000, mtime: 5000 })).toBe(
      false
    );
    expect(hasRemoteBookVersionChanged(local, { eTag: 'etag-2', size: 1000, mtime: 5000 })).toBe(
      true
    );
    expect(
      hasRemoteBookVersionChanged(
        { remoteSize: 1000, remoteMtime: 5000 },
        { size: 1400, mtime: 5000 }
      )
    ).toBe(true);
    expect(
      hasRemoteBookVersionChanged(
        { remoteSize: 1000, remoteMtime: 5000 },
        { size: 1000, mtime: 9000 }
      )
    ).toBe(true);
  });

  it('re-ingests changed remote cloud book, preserves reading anchor, recalculates % and fileSize, and falls back offline', async () => {
    // Edition 1: 1 chapter (~1000 chars)
    const v1Text = makeFb2Doc([
      { title: 'Chapter One', body: 'A'.repeat(1000) },
    ]);
    // Edition 2: chapter 1 preserved + huge chapter 2 (~1000 chars) appended -> 50% becomes ~25%
    const v2Text = makeFb2Doc([
      { title: 'Chapter One', body: 'A'.repeat(1000) },
      { title: 'Chapter Two', body: 'B'.repeat(1000) },
    ]);
    let currentBytes = new TextEncoder().encode(v1Text);
    let currentMeta: CloudFileEntry = {
      id: 'Books/Novel.fb2',
      name: 'Novel.fb2',
      relativePath: 'Books/Novel.fb2',
      isFolder: false,
      size: currentBytes.byteLength,
      mtime: 10_000,
      eTag: 'rev-v1',
    };
    let shouldFailRemote = false;

    const provider: BookSourceProvider = {
      sourceId: 'webdav:nas',
      providerType: 'webdav',
      displayName: 'Home NAS',
      canWrite: true,
      isAuthenticated: async () => true,
      authenticate: async () => {},
      logout: async () => {},
      listDirectory: async () => [currentMeta],
      getFileMeta: async () => {
        if (shouldFailRemote) throw new Error('Network offline');
        return currentMeta;
      },
      downloadFileStream: async () => {
        if (shouldFailRemote) throw new Error('Network offline');
        return new ReadableStream({
          start(controller) {
            controller.enqueue(currentBytes);
            controller.close();
          },
        });
      },
    };

    // 1. Initial open caches v1
    const first = await openOrCacheCloudBook({
      sourceProvider: provider,
      entry: currentMeta,
    });
    expect(first.kind).toBe('book');
    if (first.kind !== 'book') return;
    expect(first.metadata.remoteEtag).toBe('rev-v1');
    expect(first.metadata.chapterCount).toBe(1);

    // Save reading anchor at 50% inside Chapter 0
    await putBookState({
      pathHash: first.metadata.pathHash,
      updatedAt: 20_000,
      percent: 50,
      anchor: {
        chapterId: first.metadata.chapterIds?.[0] ?? 'ch-0',
        chapterIndex: 0,
        blockIndex: 1,
        charOffset: 100,
        contextBefore: 'AAA',
        contextAfter: 'AAA',
        globalPercent: 50,
        updatedAt: 20_000,
      },
    });

    // 2. Same version -> returned immediately from cache
    const cachedHit = await openOrCacheCloudBook({
      sourceProvider: provider,
      entry: currentMeta,
      checkRemoteUpdate: true,
    });
    expect(cachedHit.kind).toBe('book');
    if (cachedHit.kind === 'book') {
      expect(cachedHit.fromCache).toBe(true);
    }

    // 3. Server file replaced externally with v2 (2 chapters)
    currentBytes = new TextEncoder().encode(v2Text);
    currentMeta = {
      ...currentMeta,
      size: currentBytes.byteLength,
      mtime: 30_000,
      eTag: 'rev-v2',
    };

    const refreshed = await openOrCacheCloudBook({
      sourceProvider: provider,
      entry: currentMeta,
      checkRemoteUpdate: true,
    });
    expect(refreshed.kind).toBe('book');
    if (refreshed.kind !== 'book') return;
    expect(refreshed.fromCache).toBe(false);
    expect(refreshed.updatedFromCloud).toBe(true);
    expect(refreshed.metadata.chapterCount).toBe(2);
    expect(refreshed.metadata.remoteEtag).toBe('rev-v2');
    expect(refreshed.metadata.fileSize).toBe(currentBytes.byteLength);
    expect(refreshed.state?.anchor?.chapterIndex).toBe(0);
    expect(refreshed.state?.percent).toBeLessThan(35);
    expect(refreshed.state?.percent).toBeGreaterThan(15);

    const idxEntries = await getPersistedProgressIndex();
    expect(idxEntries.some((e) => Math.abs(e.p - (refreshed.state?.percent ?? 0)) < 0.1)).toBe(true);

    // 4. Offline error when opening falls back cleanly to cached v2 without throwing
    shouldFailRemote = true;
    const offlineOpen = await openOrCacheCloudBook({
      sourceProvider: provider,
      entry: currentMeta,
      checkRemoteUpdate: true,
    });
    expect(offlineOpen.kind).toBe('book');
    if (offlineOpen.kind === 'book') {
      expect(offlineOpen.fromCache).toBe(true);
      expect(offlineOpen.metadata.chapterCount).toBe(2);
    }

    // 5. Direct upload overwrite helper updates cache & recalculates % immediately
    const v3Text = makeFb2Doc([
      { title: 'Chapter One', body: 'A'.repeat(1000) },
    ]);
    const v3Bytes = new TextEncoder().encode(v3Text);
    const v3File = new File([v3Bytes], 'Novel.fb2', { type: 'text/xml', lastModified: 40_000 });
    const v3Res = await refreshCachedCloudBookFromFile({
      sourceProvider: provider,
      entry: { ...currentMeta, size: v3Bytes.byteLength, mtime: 40_000, eTag: 'rev-v3' },
      file: v3File,
      existingMeta: (await getBookMetadata(first.metadata.pathHash))!,
    });
    expect(v3Res?.metadata.remoteEtag).toBe('rev-v3');
    expect(v3Res?.metadata.chapterCount).toBe(1);
    const reloadedState = await getBookState(first.metadata.pathHash);
    expect(reloadedState?.percent).toBeGreaterThan(40);
  });
});
