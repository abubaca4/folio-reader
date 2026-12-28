import 'fake-indexeddb/auto';
import { createMemoryFileStore } from '@/platform/tests/memoryFileStore';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Fb2Parser } from '@/parsers/fb2/fb2Parser';
import { parserVersion } from '@/parsers/core/parserVersion';
import { ensureLatestParserVersion } from '@/parsers/refresh/cachedBook';
import { setPlatformFileStore } from '@/platform';
import { clearFolioDBDataForTests, getBookMetadata, putBookMetadata } from '@/storage/db';
import { CloudSyncEngine } from '../syncEngine';
import { remoteFixture, valid } from './cloudFixture';

const fileStore = createMemoryFileStore();

const installedVersion = parserVersion('fb2');

beforeEach(async () => {
  setPlatformFileStore(fileStore);
  await clearFolioDBDataForTests();
});
afterEach(() => vi.restoreAllMocks());

function engineFor(remote: ReturnType<typeof remoteFixture>) {
  return new CloudSyncEngine({
    getSyncProvider: () => null,
    getBookSourceProviders: () => [remote.provider],
    fileStore,
    isOnline: () => true,
  });
}

it.each([1, installedVersion])(
  'joins a pending source replacement and parses once at version %s',
  async (parserVersion) => {
    const remote = remoteFixture();
    const result = await remote.open();
    if (result.kind !== 'book') throw new Error('Expected book');
    const book = { ...result.metadata, parserVersion };
    await putBookMetadata(book);
    const replacement = remote.replace(valid.replace('Readable paragraph', 'New remote text'));
    const parse = vi.spyOn(Fb2Parser.prototype, 'parse');
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const download = vi
      .spyOn(remote.provider, 'downloadFileStream')
      .mockImplementation(async () => {
        await gate;
        return replacement.stream();
      });
    const engine = engineFor(remote);
    const sweep = engine.checkRemoteBookUpdate(book);
    await vi.waitFor(() => expect(download).toHaveBeenCalledTimes(1));
    const joined = engine.checkRemoteBookUpdate(book);
    const beforeRefresh = vi.fn(async () => {
      await joined;
    });
    const open = ensureLatestParserVersion(book, { beforeRefresh });
    if (parserVersion < installedVersion)
      await vi.waitFor(() => expect(beforeRefresh).toHaveBeenCalled());
    release();
    await expect(sweep).resolves.toMatchObject({ status: 'updated' });
    await expect(joined).resolves.toMatchObject({ status: 'updated' });
    await open;
    expect(await getBookMetadata(book.pathHash)).toMatchObject({
      remoteEtag: '2',
      parserVersion: installedVersion,
    });
    expect(parse).toHaveBeenCalledTimes(1);
  }
);

it('rereads newer parser output before downloading for a stale sync caller', async () => {
  const remote = remoteFixture();
  const result = await remote.open();
  if (result.kind !== 'book') throw new Error('Expected book');
  const future = { ...result.metadata, parserVersion: installedVersion + 1 };
  await putBookMetadata(future);
  remote.replace(valid.replace('Readable paragraph', 'New remote text'));
  const download = vi.spyOn(remote.provider, 'downloadFileStream');
  await expect(engineFor(remote).checkRemoteBookUpdate(result.metadata)).resolves.toMatchObject({
    status: 'up-to-date',
  });
  await expect(remote.open()).resolves.toMatchObject({ fromCache: true, metadata: future });
  expect(download).not.toHaveBeenCalled();
  expect(await getBookMetadata(future.pathHash)).toEqual(future);
});
