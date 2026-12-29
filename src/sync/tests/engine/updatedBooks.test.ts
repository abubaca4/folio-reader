import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { gzipSync } from 'node:zlib';
import { putChaptersBatch } from '@/storage/db';
import { recallPdfPassword, rememberPdfPassword } from '@/parsers/pdfPassword';
import { createMemoryFileStore } from '@/platform/tests/memoryFileStore';
import { nodeCompute } from '@/platform/tests/nodePlatform';
import {
  getBookMetadata,
  getBookState,
  getPersistedProgressIndex,
  getPersistedTombstones,
  putBookMetadata,
  putBookState,
} from '@/storage';
import type { CloudFileEntry } from '@/storage';
import type { BookSourceProvider } from '@/storage/providers';
import type { BookMetadata } from '@/types/book';
import { computeSampledContentHash, type ProgressIndexEntry } from '../../bookIdentity';
import { isNewerBookEdition, recalculateBookStateAfterReplace } from '../../localHistory';
import { CloudSyncEngine, PROGRESS_INDEX_PATH } from '../../syncEngine';

import { resetSyncEngineTestData, createMemorySyncProvider, makeBook } from './fixtures';

describe('Remote edition updates', () => {
  beforeEach(resetSyncEngineTestData);

  it('detects remote book updates via getFileMeta, streams new file, re-parses, and re-resolves ReadingAnchor', async () => {
    const syncProvider = createMemorySyncProvider(true);
    const fileStore = createMemoryFileStore();
    await fileStore.writeBytes('raw_book_1', new Uint8Array([1, 1, 1]));

    const book = makeBook({
      chapterCount: 4,
      remoteEtag: 'rev-1',
      remoteSize: 1000,
      remoteMtime: 5000,
    });
    await putBookMetadata(book);
    await putBookState({
      pathHash: book.pathHash,
      updatedAt: 5000,
      percent: 50,
      anchor: {
        chapterId: 'ch-epilogue',
        chapterIndex: 3,
        blockIndex: 2,
        charOffset: 5,
        contextBefore: 'before',
        contextAfter: 'after',
        globalPercent: 50,
        updatedAt: 5000,
      },
    });

    const newBytes = new TextEncoder().encode('Updated FB2/EPUB edition with extra chapters');
    const sourceProvider: BookSourceProvider = {
      sourceId: 'dropbox:default',
      providerType: 'dropbox',
      displayName: 'Dropbox',
      getAccountLabel: () => 'alex',
      async isAuthenticated() {
        return true;
      },
      async authenticate() {},
      async logout() {},
      async listDirectory() {
        return [];
      },
      async getFileMeta(): Promise<CloudFileEntry> {
        return {
          id: 'id:1',
          name: 'Dune.epub',
          relativePath: 'BOOKS/Dune.epub',
          isFolder: false,
          size: newBytes.byteLength,
          mtime: 9999,
          eTag: 'rev-2-updated',
          providerHash: 'dbx-new-hash-2',
        };
      },
      async downloadFileStream() {
        return new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(newBytes);
            controller.close();
          },
        });
      },
    };

    const reparseMock = vi.fn(async (target: BookMetadata): Promise<BookMetadata> => ({
      ...target,
      chapterCount: 6,
      // Simulate chapter shifted from index 3 -> index 4 when prologue/extra chapter was inserted!
      chapterIds: ['front', 'ch1', 'ch2', 'ch3', 'ch-epilogue', 'extra'],
      spineHrefs: ['front', 'ch1', 'ch2', 'ch3', 'ch-epilogue', 'extra'],
    }));

    const engine = new CloudSyncEngine({
      getSyncProvider: () => syncProvider,
      getBookSourceProviders: () => [sourceProvider],
      fileStore,
      compute: nodeCompute,
      reparseBook: reparseMock,
    });

    const result = await engine.checkRemoteBookUpdate(book);
    expect(result.status).toBe('updated');
    if (result.status === 'updated') {
      expect(result.metadata.remoteEtag).toBe('rev-2-updated');
      expect(result.metadata.providerHash).toBe('dbx-new-hash-2');
      expect(result.metadata.contentHash).toMatch(/^[a-f0-9]{64}$/);
      expect(result.state?.anchor?.chapterIndex).toBe(4);
    }
    const persisted = await getBookMetadata(book.pathHash);
    expect(persisted?.remoteEtag).toBe('rev-2-updated');
    const savedState = await getBookState(book.pathHash);
    expect(savedState?.anchor?.chapterIndex).toBe(4);
  });

  async function changedBookPullFixture(mode: string) {
    const syncProvider = createMemorySyncProvider(true);
    const fileStore = createMemoryFileStore();
    const unchangedBytes = new Uint8Array([2, 2, 2]);
    await fileStore.writeBytes('raw_book_1', new Uint8Array([1, 1, 1]));
    await fileStore.writeBytes('raw_book_2', unchangedBytes);
    // raw_book_3 intentionally absent: history-only book without a local payload.

    const changedBook = makeBook({
      pathHash: 'hash-book-1',
      opfsKey: 'raw_book_1',
      relativePath: 'BOOKS/Dune.epub',
      syncBookId: 'bk-book-1',
      contentHash: 'd'.repeat(64),
      fileSize: 3,
      remoteEtag: 'rev-1',
      remoteSize: 4096,
      remoteMtime: 5000,
      isPinned: false,
    });
    const unchangedBook = makeBook({
      pathHash: 'hash-book-2',
      opfsKey: 'raw_book_2',
      relativePath: 'BOOKS/Other.epub',
      fileName: 'Other.epub',
      sourceUri: 'alex@dropbox:/BOOKS/Other.epub',
      syncBookId: 'bk-book-2',
      fileSize: unchangedBytes.byteLength,
      remoteEtag: 'rev-1',
      remoteSize: unchangedBytes.byteLength,
      remoteMtime: 5000,
      isPinned: false,
    });
    const historyOnlyBook = makeBook({
      pathHash: 'hash-book-3',
      opfsKey: 'raw_book_3',
      relativePath: 'BOOKS/Gone.epub',
      fileName: 'Gone.epub',
      sourceUri: 'alex@dropbox:/BOOKS/Gone.epub',
      syncBookId: 'bk-book-3',
      remoteEtag: 'rev-1',
      remoteSize: 4096,
      remoteMtime: 5000,
      isPinned: true,
    });
    await putBookMetadata(changedBook);
    await putBookMetadata(unchangedBook);
    await putBookMetadata(historyOnlyBook);
    if (mode === 'local-retry') {
      await putBookState({ pathHash: changedBook.pathHash, percent: 42, updatedAt: 12000 });
    }

    const newBytes = new TextEncoder().encode('New edition bytes');
    // The received index: Dune changed on the other device (new hash),
    // Other is still the cached edition, Gone differs but has no payload.
    const remoteEntries: ProgressIndexEntry[] = [
      {
        bookId: 'bk-book-1',
        contentHash: mode === 'missing-hash' ? '' : await computeSampledContentHash(newBytes),
        pathSuffix: 'BOOKS/Dune.epub',
        fileName: 'Dune.epub',
        sourceUri: changedBook.sourceUri,
        fileSize: newBytes.byteLength,
        p: 42,
        t: 9000,
      },
      {
        bookId: 'bk-book-2',
        contentHash: await computeSampledContentHash(unchangedBytes),
        pathSuffix: 'BOOKS/Other.epub',
        fileName: 'Other.epub',
        sourceUri: unchangedBook.sourceUri,
        fileSize: 9999,
        p: 10,
        t: 9000,
      },
      {
        bookId: 'bk-book-3',
        contentHash: 'f'.repeat(64),
        pathSuffix: 'BOOKS/Gone.epub',
        fileName: 'Gone.epub',
        sourceUri: historyOnlyBook.sourceUri,
        fileSize: 999,
        p: 0,
        t: 9000,
      },
    ];
    syncProvider.files.set(
      PROGRESS_INDEX_PATH,
      gzipSync(JSON.stringify({ entries: remoteEntries, tombstones: {} }))
    );
    const getFileMeta = vi.fn(async (relativePath: string): Promise<CloudFileEntry> =>
      relativePath === 'BOOKS/Dune.epub'
        ? {
            id: 'id:1',
            name: 'Dune.epub',
            relativePath,
            isFolder: false,
            size: newBytes.byteLength,
            mtime: 9999,
            eTag: 'rev-2-updated',
            providerHash: 'dbx-new-hash-2',
          }
        : {
            id: 'id:2',
            name: 'Other.epub',
            relativePath,
            isFolder: false,
            size: 4096,
            mtime: 5000,
            eTag: 'rev-1',
            providerHash: 'dbx-provider-hash-1',
          }
    );
    const downloadFileStream = vi.fn(
      async (_relativePath: string) =>
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(newBytes);
            controller.close();
          },
        })
    );
    const sourceProvider: BookSourceProvider = {
      sourceId: 'dropbox:default',
      providerType: 'dropbox',
      displayName: 'Dropbox',
      getAccountLabel: () => 'alex',
      async isAuthenticated() {
        return true;
      },
      async authenticate() {},
      async logout() {},
      async listDirectory() {
        return [];
      },
      getFileMeta,
      downloadFileStream,
    };

    const engine = new CloudSyncEngine({
      getSyncProvider: () => syncProvider,
      getBookSourceProviders: () => [sourceProvider],
      fileStore,
      compute: nodeCompute,
      reparseBook: vi.fn(async (target: BookMetadata): Promise<BookMetadata> => ({
        ...target,
        chapterCount: 10,
      })),
    });

    return { engine, changedBook, unchangedBook, getFileMeta, downloadFileStream, fileStore };
  }

  it.each(['remote', 'local-retry', 'missing-hash'])(
    'pulls changed books with %s progress',
    async (mode) => {
      const { engine, changedBook, unchangedBook, getFileMeta, downloadFileStream, fileStore } =
        await changedBookPullFixture(mode);

      // A plain flush with a clean queue does not pull, so nothing is probed or downloaded.
      const plain = await engine.syncNow();
      expect(plain.outcome).toBe('noop-clean');
      expect(getFileMeta).not.toHaveBeenCalled();
      expect(downloadFileStream).not.toHaveBeenCalled();

      if (mode === 'local-retry') {
        getFileMeta.mockRejectedValueOnce(new Error('temporary network error'));
        expect((await engine.syncNow({ forcePull: true })).failedBookUpdates).toBe(1);
        expect(await fileStore.exists('raw_book_1')).toBe(true);
        expect(downloadFileStream).not.toHaveBeenCalled();
        getFileMeta.mockClear();
      }
      const pulled = await engine.syncNow({ forcePull: true });
      expect(pulled.outcome).toBe('synced');
      if (mode !== 'missing-hash') {
        expect((await getBookState(changedBook.pathHash))?.percent).toBe(
          mode === 'remote' ? 42 : 21
        );
      }
      expect(pulled.updatedBooks).toBe(1);
      expect(downloadFileStream.mock.calls.map(([path]) => path)).toEqual(['BOOKS/Dune.epub']);
      // Only the hash-changed cached book reaches the server: the unchanged
      // cached book costs no probe, and the history-only book is skipped.
      expect(getFileMeta.mock.calls.map(([path]) => path)).toEqual(['BOOKS/Dune.epub']);
      expect((await getBookMetadata(changedBook.pathHash))?.remoteEtag).toBe('rev-2-updated');
      expect((await getBookMetadata(unchangedBook.pathHash))?.remoteEtag).toBe('rev-1');
    }
  );

  async function absorbFixture(entryHash: string) {
    const syncProvider = createMemorySyncProvider(true);
    const fileStore = createMemoryFileStore();
    const newBytes = new TextEncoder().encode('New edition bytes');
    const winnerHash = await computeSampledContentHash(newBytes);
    await fileStore.writeBytes('raw_loser', new Uint8Array([1, 1, 1]));
    await fileStore.writeBytes('raw_winner', newBytes);
    const anchor = {
      chapterId: 'ch1',
      chapterIndex: 0,
      blockIndex: 1,
      charOffset: 2,
      contextBefore: 'a',
      contextAfter: 'b',
      globalPercent: 99.8,
      updatedAt: 8000,
    };
    await putBookMetadata(
      makeBook({
        pathHash: 'dup-legacy',
        relativePath: 'cloud/webdav:nas/Books/Same.zip::member.fb2',
        sourceUri: 'user@webdav:/Books/Same.zip::member.fb2',
        sourceId: 'webdav:nas',
        syncBookId: 'bk-shared',
        contentHash: 'a'.repeat(64),
        archiveInnerPath: 'member.fb2',
        fileName: 'member.fb2',
        title: 'Same',
        isPinned: true,
        lastOpenedAt: 8000,
        remoteEtag: 'rev-2',
        remoteSize: newBytes.byteLength,
        remoteMtime: 9000,
        chapterIds: ['ch1', 'ch2'],
        spineHrefs: ['ch1', 'ch2'],
        opfsKey: 'raw_loser',
        fileSize: 3,
      })
    );
    await putBookMetadata(
      makeBook({
        pathHash: 'dup-host',
        relativePath: 'cloud/webdav:nas@user~nas.example/Books/Same.zip::member.fb2',
        sourceUri: 'user~nas.example@webdav:/Books/Same.zip::member.fb2',
        sourceId: 'webdav:nas',
        syncBookId: 'bk-shared',
        contentHash: winnerHash,
        archiveInnerPath: 'member.fb2',
        fileName: 'member.fb2',
        title: 'Same',
        isPinned: false,
        lastOpenedAt: 9000,
        remoteEtag: 'rev-2',
        remoteSize: newBytes.byteLength,
        remoteMtime: 9000,
        chapterIds: ['ch1', 'ch2'],
        spineHrefs: ['ch1', 'ch2'],
        opfsKey: 'raw_winner',
        fileSize: newBytes.byteLength,
      })
    );
    await putBookState({
      pathHash: 'dup-host',
      updatedAt: 9000,
      percent: 99.8,
      anchor: { ...anchor, updatedAt: 9000 },
    });
    await putBookState({
      pathHash: 'dup-legacy',
      updatedAt: 8000,
      percent: 99.8,
      anchor,
      bookmarks: [{ id: 'loser-mark', label: 'L', createdAt: 7000, anchor }],
    });
    const remoteEntries: ProgressIndexEntry[] = [
      {
        bookId: 'bk-shared',
        contentHash: entryHash,
        pathSuffix: 'Books/Same.zip::member.fb2',
        fileName: 'member.fb2',
        sourceUri: 'user~nas.example@webdav:/Books/Same.zip::member.fb2',
        archiveInnerPath: 'member.fb2',
        fileSize: newBytes.byteLength,
        p: 99.8,
        t: 9000,
        stateUpdatedAt: 9000,
      },
    ];
    syncProvider.files.set(
      PROGRESS_INDEX_PATH,
      gzipSync(JSON.stringify({ entries: remoteEntries, tombstones: {} }))
    );
    const sourceProvider: BookSourceProvider = {
      sourceId: 'webdav:nas',
      providerType: 'webdav',
      displayName: 'NAS',
      getAccountLabel: () => 'user~nas.example',
      async isAuthenticated() {
        return true;
      },
      async authenticate() {},
      async logout() {},
      async listDirectory() {
        return [];
      },
      async getFileMeta(relativePath: string): Promise<CloudFileEntry> {
        return {
          id: 'id:1',
          name: 'Same.zip',
          relativePath,
          isFolder: false,
          size: newBytes.byteLength,
          mtime: 9000,
          eTag: 'rev-2',
          providerHash: 'ph2',
        };
      },
      async downloadFileStream() {
        return new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(newBytes);
            c.close();
          },
        });
      },
    };
    const engine = new CloudSyncEngine({
      getSyncProvider: () => syncProvider,
      getBookSourceProviders: () => [sourceProvider],
      fileStore,
      compute: nodeCompute,
      reparseBook: vi.fn(async (target: BookMetadata): Promise<BookMetadata> => ({ ...target })),
    });
    return { engine, fileStore, winnerHash };
  }

  it('absorbs a duplicate cached record into the same-bookId winner whose hash matches the index', async () => {
    const winnerHash = await computeSampledContentHash(
      new TextEncoder().encode('New edition bytes')
    );
    const { engine, fileStore } = await absorbFixture(winnerHash);
    rememberPdfPassword('dup-legacy', 'obsolete');
    await engine.syncNow({ forcePull: true });

    expect(await getBookMetadata('dup-legacy')).toBeUndefined();
    expect(await fileStore.exists('raw_loser')).toBe(false);
    expect(recallPdfPassword('dup-legacy')).toBeUndefined();
    const winner = await getBookMetadata('dup-host');
    expect(winner?.isPinned).toBe(true);
    expect(await fileStore.exists('raw_winner')).toBe(true);
    const winnerState = await getBookState('dup-host');
    expect(winnerState?.bookmarks?.map((b) => b.id)).toContain('loser-mark');
    // The shared index entry survives untouched: one entry, no tombstone.
    expect((await getPersistedProgressIndex()).map((e) => e.bookId)).toEqual(['bk-shared']);
    expect((await getPersistedTombstones())['bk-shared']).toBeUndefined();
  });

  it.each([false, true])(
    'checks text before merging across WebDAV hosts with a shared id (found: %s)',
    async (found) => {
      const hash = await computeSampledContentHash(new TextEncoder().encode('New edition bytes'));
      const { engine, fileStore } = await absorbFixture(hash);
      const old = (await getBookMetadata('dup-legacy'))!;
      const next = (await getBookMetadata('dup-host'))!;
      const state = (await getBookState(old.pathHash))!;
      await putBookMetadata({
        ...old,
        sourceUri: 'user~other.example@webdav:/Books/Same.zip::member.fb2',
      });
      await putBookMetadata({
        ...next,
        chapterIds: ['new', 'renamed'],
        totalChars: old.totalChars * 2,
      });
      await putBookState({
        ...state,
        updatedAt: 12000,
        anchor: {
          ...state.anchor!,
          contextBefore: 'the reading ',
          contextAfter: 'position',
          updatedAt: 12000,
        },
      });
      await putChaptersBatch([
        {
          pathHash: next.pathHash,
          chapterIndex: 1,
          chapterId: 'renamed',
          title: 'Renamed',
          html: found
            ? '<p data-block="0">the reading position</p>'
            : '<p data-block="0">different book</p>',
          blockCount: 1,
          cumulativeCharOffset: 10,
          charCount: 20,
        },
      ]);
      expect((await engine.syncNow({ forcePull: true })).outcome).toBe('synced');
      expect(await fileStore.exists('raw_loser')).toBe(!found);
      if (found)
        expect((await getBookState(next.pathHash))?.anchor).toMatchObject({
          chapterId: 'renamed',
          chapterIndex: 1,
          charOffset: 12,
        });
    }
  );

  it('retains the previous copy if its original anchor cannot be found in the winning edition', async () => {
    const hash = await computeSampledContentHash(new TextEncoder().encode('New edition bytes'));
    const { engine, fileStore } = await absorbFixture(hash);
    const winner = (await getBookMetadata('dup-host'))!;
    await putBookMetadata({ ...winner, chapterIds: ['renamed', 'ch2'] });
    await engine.syncNow({ forcePull: true });
    expect(await fileStore.exists('raw_loser')).toBe(true);
    expect((await getBookState('dup-legacy'))?.bookmarks?.[0]?.id).toBe('loser-mark');
  });

  it.each([true, false])(
    'retries duplicate merge after LRU eviction when space can be freed (%s)',
    async (canFree) => {
      const hash = await computeSampledContentHash(new TextEncoder().encode('New edition bytes'));
      const { engine, fileStore } = await absorbFixture(hash);
      if (canFree) {
        for (const [id, time] of [
          ['oldest', 10],
          ['newer', 20],
        ] as const) {
          await fileStore.writeBytes(id, new Uint8Array([1]));
          await putBookMetadata(
            makeBook({
              pathHash: id,
              opfsKey: id,
              isPinned: false,
              lastOpenedAt: time,
              relativePath: id,
              sourceId: undefined,
              sourceUri: undefined,
              syncBookId: id,
            })
          );
        }
      }
      let failed = false;
      const originalPut = IDBObjectStore.prototype.put;
      const spy = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (
        this: IDBObjectStore,
        value,
        key
      ) {
        if (
          !failed &&
          this.name === 'states' &&
          this.transaction.objectStoreNames.contains('assets')
        ) {
          failed = true;
          throw new DOMException('No space', 'QuotaExceededError');
        }
        return originalPut.call(this, value, key);
      });
      const log = vi.spyOn(console, 'error').mockImplementation(() => {});
      try {
        expect((await engine.syncNow({ forcePull: true })).outcome).toBe(
          canFree ? 'synced' : 'error'
        );
      } finally {
        spy.mockRestore();
        log.mockRestore();
      }
      expect(failed).toBe(true);
      if (canFree) {
        expect(await fileStore.exists('oldest')).toBe(false);
        expect(await fileStore.exists('newer')).toBe(true);
        expect(await fileStore.exists('raw_loser')).toBe(false);
        expect((await getBookMetadata('dup-host'))?.isPinned).toBe(true);
        expect((await getBookState('dup-host'))?.bookmarks?.[0]?.id).toBe('loser-mark');
        return;
      }
      expect((await getBookMetadata('dup-host'))?.isPinned).toBe(false);
      expect((await getBookMetadata('dup-legacy'))?.isPinned).toBe(true);
      expect((await getBookState('dup-legacy'))?.bookmarks?.[0]?.id).toBe('loser-mark');
      expect(await fileStore.exists('raw_loser')).toBe(true);
    }
  );

  it('uses chapter order and server modification time when comparing equivalent editions', async () => {
    const toc = ['One', 'Two'].map((title, chapterIndex) => ({
      title,
      id: title,
      chapterIndex,
      children: [],
    }));
    const old = makeBook({ toc, remoteMtime: 200 });
    expect(await isNewerBookEdition(old, { ...old, remoteMtime: 300 })).toBe(true);
    expect(await isNewerBookEdition(old, { ...old, remoteMtime: 100, lastOpenedAt: 9999 })).toBe(
      false
    );
    expect(
      await isNewerBookEdition(old, { ...old, remoteMtime: 300, toc: toc.slice().reverse() })
    ).toBe(false);
  });

  it('finds a full text anchor after chapter rename and id reuse, regardless of byte size', async () => {
    const old = makeBook({
      chapterCount: 1,
      chapterIds: ['sec-0'],
      totalChars: 1000,
      contentHash: 'old',
    });
    const next = makeBook({
      pathHash: 'new',
      chapterCount: 2,
      chapterIds: ['sec-0', 'renamed'],
      totalChars: 2000,
      fileSize: 10,
      contentHash: 'new',
    });
    const chapters = ['opening only', 'the opening words continue'].map((text, chapterIndex) => ({
      pathHash: next.pathHash,
      chapterId: next.chapterIds![chapterIndex]!,
      chapterIndex,
      title: 'Changed',
      html: '<p data-block="0">' + text + '</p>',
      blockCount: 1,
      cumulativeCharOffset: 0,
      charCount: text.length,
    }));
    await putChaptersBatch(chapters);
    const state = {
      pathHash: old.pathHash,
      updatedAt: 2,
      percent: 30,
      anchor: {
        chapterId: 'sec-0',
        chapterIndex: 0,
        blockIndex: 0,
        charOffset: 8,
        updatedAt: 2,
        globalPercent: 30,
        contextBefore: 'opening ',
        contextAfter: 'words continue',
      },
    };
    expect(await isNewerBookEdition(old, next, state)).toBe(true);
    expect(await isNewerBookEdition(old, { ...next, totalChars: 900, fileSize: 9000 }, state)).toBe(
      false
    );
    expect(recalculateBookStateAfterReplace(old, next, state, 3, chapters)?.anchor).toMatchObject({
      chapterId: 'renamed',
      chapterIndex: 1,
      charOffset: 12,
    });
  });

  it('keeps duplicate records when no record carries the index edition hash', async () => {
    const { engine, fileStore } = await absorbFixture('f'.repeat(64));
    await engine.syncNow({ forcePull: true });
    expect(await getBookMetadata('dup-legacy')).toBeDefined();
    expect(await getBookMetadata('dup-host')).toBeDefined();
    expect(await fileStore.exists('raw_loser')).toBe(true);
  });
});
