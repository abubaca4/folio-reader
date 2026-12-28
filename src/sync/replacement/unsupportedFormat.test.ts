import 'fake-indexeddb/auto';
import { createMemoryFileStore } from '@/platform/tests/memoryFileStore';
import { BlobWriter, TextReader, ZipWriter } from '@zip.js/zip.js';
import { beforeEach, expect, it } from 'vitest';
import { BookParseError, getUnsupportedFormat } from '@/parsers/import/bookParseError';
import { getPlatform, setPlatformFileStore } from '@/platform';
import { clearFolioDBDataForTests, getPersistedProgressIndex, listBooks } from '@/storage/db';
import { openOrCacheCloudBook } from '../cloudBookLoader';
import { remoteFixture, valid } from './cloudFixture';

beforeEach(async () => {
  setPlatformFileStore(createMemoryFileStore());
  await clearFolioDBDataForTests();
});

const topaz = new Uint8Array([0x54, 0x50, 0x5a, 0x30, 0, 0, 0, 0]);

async function zip(entries: Record<string, string>) {
  const writer = new ZipWriter(new BlobWriter());
  for (const [path, content] of Object.entries(entries)) {
    await writer.add(path, new TextReader(content));
  }
  return writer.close();
}

it('cleans up after opening a diagnostically browsable Kindle file', async () => {
  const remote = remoteFixture('Novel.azw1');
  remote.replace(topaz);
  const error = await remote.open().catch((failure: unknown) => failure);
  expect(getUnsupportedFormat(error)).toBe('Kindle Topaz (AZW1 / TPZ)');
  expect(await listBooks()).toEqual([]);
  expect(await getPersistedProgressIndex()).toEqual([]);
  expect(await getPlatform().fileStore.listKeys()).toEqual([]);
});

it('preserves the diagnostic and readable edition after a cloud replacement failure', async () => {
  const remote = remoteFixture();
  await remote.open();
  const [book] = await listBooks();
  const history = await getPersistedProgressIndex();
  remote.replace(topaz);
  const error = await remote.open().catch((failure: unknown) => failure);
  expect(error).toBeInstanceOf(BookParseError);
  expect(getUnsupportedFormat(error)).toBe('Kindle Topaz (AZW1 / TPZ)');
  expect(await listBooks()).toEqual([book]);
  expect(await getPersistedProgressIndex()).toEqual(history);
  expect(await getPlatform().fileStore.listKeys()).toEqual([book!.opfsKey]);
});

it.each([
  ['non-ZIP bytes', 'Kindle Topaz (AZW1 / TPZ)'],
  ['ZIP package', 'FictionBook 3 (FB3)'],
] as const)('reports %s when refreshing an inherited archive member', async (kind, format) => {
  const remote = remoteFixture('Novel.zip');
  remote.replace(await zip({ 'book.fb2': valid }));
  await remote.open();
  const [book] = await listBooks();
  expect(book?.archiveInnerPath).toBe('book.fb2');
  remote.replace(
    kind === 'non-ZIP bytes'
      ? topaz
      : await zip({
          'fb3/description.xml':
            '<fb3-description xmlns="http://www.fictionbook.org/FictionBook3/description"/>',
          'fb3/body.xml': '<fb3-body/>',
        })
  );
  const error = await remote.open().catch((failure: unknown) => failure);
  expect(getUnsupportedFormat(error)).toBe(format);
  const exact = await openOrCacheCloudBook({
    sourceProvider: remote.provider,
    entry: remote.entry(),
    archiveInnerPath: 'book.fb2',
  }).catch((failure: unknown) => failure);
  expect(exact).toBeInstanceOf(BookParseError);
  expect(getUnsupportedFormat(exact)).toBeUndefined();
  expect(await listBooks()).toEqual([book]);
  expect(await getPlatform().fileStore.listKeys()).toEqual([book!.opfsKey]);
});
