import 'fake-indexeddb/auto';
import { createMemoryFileStore } from '@/platform/tests/memoryFileStore';
import { BlobWriter, TextReader, ZipWriter } from '@zip.js/zip.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as parserClient from '@/parsers/import/client';
import { getPlatform, setPlatformFileStore } from '@/platform';
import {
  CacheManager,
  clearFolioDBDataForTests,
  getBookChapters,
  getBookMetadata,
  getBookState,
  getPersistedProgressIndex,
  listBooks,
  putBookState,
  putPersistedProgressIndex,
  resetFolioDBForTests,
  listBookStates,
} from '@/storage';
import * as replacement from '@/storage/replacement/commit';
import {
  cacheCloudFolderBook,
  handleUploadedCloudBookFile,
  openOrCacheCloudBook,
} from '../cloudBookLoader';
import { computeSampledContentHash } from '../bookIdentity';
import { CloudSyncEngine } from '../syncEngine';
import { remoteFixture, valid } from './cloudFixture';

async function makeArchive(names = ['one.fb2', 'two.fb2']) {
  const writer = new ZipWriter(new BlobWriter(), { level: 0, useWebWorkers: false });
  for (const name of names) await writer.add(name, new TextReader(valid));
  return writer.close();
}

function cacheOptions(remote: ReturnType<typeof remoteFixture>) {
  return { sourceProvider: remote.provider, entry: remote.entry(), cacheOnly: true };
}

describe('cloud cache downloads', () => {
  beforeEach(async () => {
    setPlatformFileStore(createMemoryFileStore());
    await clearFolioDBDataForTests();
    resetFolioDBForTests();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await clearFolioDBDataForTests();
    resetFolioDBForTests();
  });

  it.each(['start-empty', 'use-cloud'] as const)(
    'keeps reading history attached to a cache-only book after switching with %s',
    async (strategy) => {
      const read = remoteFixture();
      const unread = remoteFixture('Unread.fb2');
      const target = {
        ...unread.provider,
        sourceId: 'webdav:other',
        readSyncFile: async () => null,
        writeSyncFile: vi.fn(),
        deleteSyncFile: vi.fn(),
      };
      const engine = new CloudSyncEngine({ getSyncProvider: () => target });
      await putPersistedProgressIndex([
        {
          bookId: 'read',
          contentHash: '',
          pathSuffix: 'Books/Novel.fb2',
          fileName: 'Novel.fb2',
          sourceUri: 'reader@webdav:/Books/Novel.fb2',
          p: 40,
          t: 200,
          stateUpdatedAt: 200,
          lastOpenedAt: 100,
        },
      ]);
      await openOrCacheCloudBook(cacheOptions(read));
      await openOrCacheCloudBook(cacheOptions(unread));
      expect(await listBooks()).toMatchObject([
        { cachedWithoutReading: true, lastOpenedAt: 0 },
        { cachedWithoutReading: true, lastOpenedAt: 0 },
      ]);

      expect(await engine.switchSyncBackend(target, strategy)).toMatchObject({ outcome: 'synced' });
      expect(await getPersistedProgressIndex()).toMatchObject([
        { bookId: 'read', lastOpenedAt: 100, p: 40, stateUpdatedAt: 200 },
      ]);
    }
  );

  it('keeps the original open date when an upload replaces a cloud-only edition', async () => {
    const remote = remoteFixture();
    const file = remote.replace(valid.replace('Readable paragraph', 'New edition'));
    const history = {
      bookId: 'read',
      contentHash: '',
      pathSuffix: 'Books/Novel.fb2',
      fileName: 'Novel.fb2',
      sourceId: remote.provider.sourceId,
      sourceUri: 'reader@webdav:/Books/Novel.fb2',
      p: 40,
      t: 200,
      stateUpdatedAt: 200,
      lastOpenedAt: 100,
    };
    await putPersistedProgressIndex([history]);
    expect(
      await handleUploadedCloudBookFile({
        file,
        entry: remote.entry(),
        sourceProvider: remote.provider,
        progressIndex: [history],
      })
    ).toMatchObject({ updatedHistoryOrCache: true });

    expect(await listBooks()).toMatchObject([{ syncBookId: 'read', lastOpenedAt: 100 }]);
    const [updated] = await getPersistedProgressIndex();
    expect(updated).toMatchObject({ bookId: 'read', lastOpenedAt: 100 });
    expect(updated?.t).toBeGreaterThan(history.t);
  });

  it.each(['single', 'folder'])(
    'preserves reading history and pinning for a %s download',
    async (mode) => {
      const remote = remoteFixture();
      const signal = new AbortController().signal;
      const sync = {
        getCachedOrLoadProgressIndex: vi.fn(),
        markBookStateDirty: vi.fn(),
        markProgressIndexDirty: vi.fn(),
        pullOpenedBookState: vi.fn(),
      };
      const download = () =>
        mode === 'single'
          ? openOrCacheCloudBook({
              ...cacheOptions(remote),
              syncEngine: sync as unknown as CloudSyncEngine,
            })
          : cacheCloudFolderBook(remote.provider, remote.entry(), 'auto', signal, 100_000);
      const history = [
        {
          bookId: 'read',
          contentHash: '',
          pathSuffix: 'Books/Novel.fb2',
          fileName: 'Novel.fb2',
          sourceId: remote.provider.sourceId,
          sourceUri: 'reader@webdav:/Books/Novel.fb2',
          p: 40,
          t: 100,
          stateUpdatedAt: 120,
          bookmarkTombstones: { removed: 115 },
        },
      ];
      await putPersistedProgressIndex(history);
      await download();
      const [first] = await listBooks();
      expect(first).toMatchObject({
        syncBookId: 'read',
        isPinned: false,
        lastOpenedAt: 0,
        cachedWithoutReading: true,
      });
      const { pathHash } = first!;
      const state = await getBookState(pathHash);
      expect(state).toMatchObject({
        updatedAt: 120,
        percent: 40,
        bookmarkTombstones: { removed: 115 },
      });
      const cache = new CacheManager();
      await cache.setPinned(pathHash, true);
      await cache.touchBookOpened(pathHash);
      const opened = await getBookMetadata(pathHash);
      remote.replace(valid.replace('Readable paragraph', 'New edition'));
      await download();
      expect(await getBookMetadata(pathHash)).toMatchObject({
        remoteEtag: '2',
        syncBookId: 'read',
        isPinned: true,
        lastOpenedAt: opened?.lastOpenedAt,
      });
      expect(await getBookState(pathHash)).toMatchObject({
        syncBookId: 'read',
        percent: 52.73,
        bookmarkTombstones: { removed: 115 },
      });
      expect(await getPersistedProgressIndex()).toEqual(history);
      expect(await getPlatform().fileStore.exists(first!.opfsKey!)).toBe(false);
      for (const method of Object.values(sync)) expect(method).not.toHaveBeenCalled();
    }
  );

  it('discards a folder replacement when reading state or the managed account changes in flight', async () => {
    let account = 'reader';
    const remote = remoteFixture('Novel.fb2', { getAccountLabel: () => account });
    const download = () =>
      cacheCloudFolderBook(
        remote.provider,
        remote.entry(),
        'auto',
        new AbortController().signal,
        100_000
      );
    await download();
    const [book] = await listBooks();
    const edited = { pathHash: book!.pathHash, updatedAt: 900, percent: 80 };
    const replacement = remote.replace(valid.replace('Readable paragraph', 'Replacement'));
    remote.provider.downloadFileStream = async () => {
      await putBookState(edited);
      return replacement.stream();
    };
    await expect(download()).rejects.toMatchObject({ name: 'AbortError' });
    remote.provider.downloadFileStream = async () => {
      account = 'other';
      return replacement.stream();
    };
    await expect(download()).rejects.toMatchObject({ name: 'AbortError' });
    expect(await listBooks()).toEqual([book]);
    expect(await getBookState(book!.pathHash)).toEqual(edited);
    expect(await getPlatform().fileStore.listKeys()).toEqual([book!.opfsKey]);
  });

  it('isolates cached archive selections and retains the raw ZIP until its last owner leaves', async () => {
    let account = 'reader';
    const remote = remoteFixture('Stories.zip', { getAccountLabel: () => account });
    remote.replace(await makeArchive());
    const archive = await openOrCacheCloudBook(cacheOptions(remote));
    if (archive.kind !== 'archive-directory') throw new Error('Expected archive directory');
    account = 'other';
    await expect(archive.selectMember({ entry: archive.entries[0]! })).rejects.toMatchObject({
      name: 'AbortError',
    });
    expect(await listBooks()).toEqual([]);
    account = 'reader';
    const first = await archive.selectMember({ entry: archive.entries[0]! });
    const second = await archive.selectMember({ entry: archive.entries[1]! });
    await archive.release();
    expect(first.metadata).toMatchObject({ archiveInnerPath: 'one.fb2', opfsKey: archive.opfsKey });
    expect(second.metadata).toMatchObject({
      archiveInnerPath: 'two.fb2',
      opfsKey: archive.opfsKey,
    });
    const targeted = await openOrCacheCloudBook({
      ...cacheOptions(remote),
      archiveInnerPath: 'two.fb2',
    });
    expect(targeted).toMatchObject({
      fromCache: true,
      metadata: { pathHash: second.metadata.pathHash },
    });
    const cache = new CacheManager();
    await cache.evictBook(first.metadata.pathHash);
    expect(await getBookChapters(second.metadata.pathHash)).not.toHaveLength(0);
    const store = getPlatform().fileStore;
    expect(await store.exists(archive.opfsKey)).toBe(true);
    await cache.evictBook(second.metadata.pathHash);
    expect(await store.exists(archive.opfsKey)).toBe(false);
    expect(await getPersistedProgressIndex()).toEqual([]);
  });

  it('disposes a picker cancelled while its selected member is staging', async () => {
    const remote = remoteFixture('Stories.zip');
    remote.replace(await makeArchive());
    const archive = await openOrCacheCloudBook(cacheOptions(remote));
    if (archive.kind !== 'archive-directory') throw new Error('Expected archive directory');
    let markEntered!: () => void;
    let unblock!: () => void;
    const entered = new Promise<void>((resolve) => {
      markEntered = resolve;
    });
    const proceed = new Promise<void>((resolve) => {
      unblock = resolve;
    });
    const parse = parserClient.importBookFromOpfsFile;
    vi.spyOn(parserClient, 'importBookFromOpfsFile').mockImplementation(async (request) => {
      markEntered();
      await proceed;
      return parse(request);
    });
    const controller = new AbortController();
    const selected = archive.selectMember({
      entry: archive.entries[0]!,
      signal: controller.signal,
    });
    await entered;
    controller.abort();
    const released = archive.release();
    unblock();
    await expect(selected).rejects.toMatchObject({ name: 'AbortError' });
    await released;
    expect(await getPlatform().fileStore.listKeys()).toEqual([]);
    expect(await listBooks()).toEqual([]);
  });

  it('rejects a picker from before a competing member download', async () => {
    const remote = remoteFixture('Stories.zip');
    remote.replace(await makeArchive());
    const stale = await openOrCacheCloudBook(cacheOptions(remote));
    if (stale.kind !== 'archive-directory') throw new Error('Expected archive directory');
    remote.replace(await makeArchive());
    const newer = await openOrCacheCloudBook({
      ...cacheOptions(remote),
      archiveInnerPath: 'one.fb2',
    });
    if (newer.kind !== 'book') throw new Error('Expected selected book');
    await expect(stale.selectMember({ entry: stale.entries[0]! })).rejects.toMatchObject({
      name: 'AbortError',
    });
    await stale.release();
    expect(await listBooks()).toEqual([newer.metadata]);
    expect(await getPlatform().fileStore.listKeys()).toEqual([newer.metadata.opfsKey]);
  });

  it('keeps both members readable when a renamed archive member occupies the original key', async () => {
    const remote = remoteFixture('Stories.zip');
    remote.replace(await makeArchive(['one.fb2']));
    const first = await openOrCacheCloudBook(cacheOptions(remote));
    if (first.kind !== 'book') throw new Error('Expected original member');
    const { pathHash } = first.metadata;
    await putBookState({ pathHash, updatedAt: 900, percent: 70 });
    remote.replace(await makeArchive(['two.fb2']));
    const renamed = await openOrCacheCloudBook(cacheOptions(remote));
    expect(renamed).toMatchObject({ metadata: { pathHash, archiveInnerPath: 'two.fb2' } });
    const state = await getBookState(pathHash);
    expect(state).toMatchObject({ percent: 70 });
    const cacheMember = (archiveInnerPath: string) =>
      openOrCacheCloudBook({ ...cacheOptions(remote), archiveInnerPath });
    await expect(cacheMember('one.fb2')).rejects.toThrow(
      'Requested archive entry one.fb2 not found'
    );
    remote.replace(await makeArchive());
    const returned = await cacheMember('one.fb2');
    if (returned.kind !== 'book') throw new Error('Expected returning member');
    expect(returned.metadata.archiveInnerPath).toBe('one.fb2');
    expect(returned.metadata.pathHash).not.toBe(pathHash);
    expect(await getBookState(pathHash)).toEqual(state);
    expect(await getBookState(returned.metadata.pathHash)).toBeUndefined();
    await expect(cacheMember('one.fb2')).resolves.toMatchObject({
      fromCache: true,
      metadata: { pathHash: returned.metadata.pathHash },
    });
    await expect(cacheMember('two.fb2')).resolves.toMatchObject({
      metadata: { pathHash, archiveInnerPath: 'two.fb2', remoteEtag: '4' },
    });
    expect(await getBookState(pathHash)).toMatchObject({ percent: 70 });
    for (const book of await listBooks()) {
      expect(await getBookChapters(book.pathHash)).not.toHaveLength(0);
    }
    expect(await listBooks()).toHaveLength(2);
  });

  it.each(['single', 'folder', 'picker'])(
    'aborts a %s hydration after its history is deleted',
    async (mode) => {
      const remote = remoteFixture(mode === 'picker' ? 'Stories.zip' : 'Novel.fb2');
      if (mode === 'picker') remote.replace(await makeArchive());
      const history = [
        {
          bookId: 'read',
          contentHash: await computeSampledContentHash(new TextEncoder().encode(valid)),
          pathSuffix: remote.entry().relativePath,
          fileName: 'Novel.fb2',
          p: 40,
          t: 100,
        },
      ];
      await putPersistedProgressIndex(history);
      const commit = replacement.commitBookReplacement;
      vi.spyOn(replacement, 'commitBookReplacement').mockImplementationOnce(async (...args) => {
        await putPersistedProgressIndex([]);
        return commit(...args);
      });
      if (mode === 'folder') {
        await expect(
          cacheCloudFolderBook(
            remote.provider,
            remote.entry(),
            'auto',
            new AbortController().signal,
            100_000
          )
        ).rejects.toMatchObject({ name: 'AbortError' });
      } else if (mode === 'picker') {
        const archive = await openOrCacheCloudBook(cacheOptions(remote));
        if (archive.kind !== 'archive-directory') throw new Error('Expected archive directory');
        await expect(archive.selectMember({ entry: archive.entries[0]! })).rejects.toMatchObject({
          name: 'AbortError',
        });
        await archive.release();
      } else {
        await expect(openOrCacheCloudBook(cacheOptions(remote))).rejects.toMatchObject({
          name: 'AbortError',
        });
      }
      expect(await listBooks()).toEqual([]);
      expect(await listBookStates()).toEqual([]);
      expect(await getPlatform().fileStore.listKeys()).toEqual([]);
      expect(await getPersistedProgressIndex()).toEqual([]);
    }
  );
});
