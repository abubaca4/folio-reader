import 'fake-indexeddb/auto';
import { BlobWriter, TextReader, ZipWriter } from '@zip.js/zip.js';
import { beforeEach, expect, it, vi } from 'vitest';
import { setPlatformFileStore } from '@/platform';
import { CacheManager } from '@/storage/cacheManager';
import {
  clearFolioDBDataForTests,
  getBookMetadata,
  getChapter,
  IndexedDBFallbackFileStore,
  listBooks,
} from '@/storage/db';
import { importBookStream, importArchiveEntryFromOpfs } from '../parserClient';
import { importStoredSource, releaseUnownedSource } from './localSource';

const store = new IndexedDBFallbackFileStore();
const source = { fileName: 'group.zip', relativePath: 'local/group.zip' };
beforeEach(async () => {
  await clearFolioDBDataForTests();
  setPlatformFileStore(store);
});
async function archive() {
  const zip = new ZipWriter(new BlobWriter());
  for (const [name, body] of [
    ['a', 'one'],
    ['b', 'two books'],
    ['c', ''],
  ] as const) {
    await zip.add(
      name + '.fb2',
      new TextReader(
        body
          ? '<FictionBook><body><section><p>' + body + '</p></section></body></FictionBook>'
          : '<invalid/>'
      )
    );
  }
  const dir = await importBookStream({ ...source, stream: (await zip.close()).stream() });
  if (dir.kind !== 'archive-directory') throw Error('Expected picker');
  return dir;
}
it('keeps both members through rejected parse, quota recovery and picker disposal until last eviction', async () => {
  const dir = await archive();
  const { opfsKey } = dir;
  const select = async (index: number) => {
    const result = await importArchiveEntryFromOpfs({
      ...source,
      opfsKey,
      archiveEntryIndex: dir.entries[index]!.entryIndex,
    });
    if (result.kind !== 'book') throw Error('Expected book');
    return result.metadata;
  };
  const a = await select(0),
    b = await select(1);
  expect(a.pathHash).not.toBe(b.pathHash);
  expect(a.contentHash).not.toBe(b.contentHash);
  expect(a.fileSize).toBe(dir.entries[0]!.uncompressedSize);
  expect(b.fileSize).toBe(dir.entries[1]!.uncompressedSize);
  await expect(select(2)).rejects.toThrow('Expected a FictionBook document');
  await releaseUnownedSource(opfsKey);
  await expect(
    importStoredSource({ ...source, opfsKey }, async () => {
      throw new DOMException('full', 'QuotaExceededError');
    })
  ).rejects.toThrow('quota exceeded');
  expect(await listBooks()).toHaveLength(2);
  await select(0);
  expect(await getBookMetadata(b.pathHash)).toEqual(b);
  expect((await getChapter(b.pathHash, 0))?.html).toContain('two books');
  const cache = new CacheManager(store);
  const unlink = vi.spyOn(store, 'deleteFile');
  try {
    await cache.evictBook(a.pathHash);
    expect(await store.exists(opfsKey)).toBe(true);
    await cache.evictBook(b.pathHash);
    expect(unlink.mock.calls.filter(([key]) => key === opfsKey)).toHaveLength(1);
  } finally {
    unlink.mockRestore();
  }
});
it('releases a cancelled picker with no owner', async () => {
  const dir = await archive();
  await releaseUnownedSource(dir.opfsKey);
  expect(await store.exists(dir.opfsKey)).toBe(false);
});
it('does not replay a consumed stream after quota failure', async () => {
  const write = vi.spyOn(store, 'writeFromStream').mockImplementation(async (_key, stream) => {
    await stream.getReader().read();
    throw new DOMException('full', 'QuotaExceededError');
  });
  try {
    await expect(
      importBookStream({ ...source, stream: new Blob(['x']).stream() })
    ).rejects.toMatchObject({ name: 'QuotaExceededError' });
    expect(write).toHaveBeenCalledTimes(1);
  } finally {
    write.mockRestore();
  }
});
