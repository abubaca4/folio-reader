import 'fake-indexeddb/auto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { setPlatformFileStore } from '@/platform';
import {
  clearFolioDBDataForTests,
  getBookMetadata,
  getChapter,
  getFolioDB,
  IndexedDBFallbackFileStore,
  putBookMetadata,
  putChaptersBatch,
  putPersistedProgressIndex,
} from '@/storage/db';
import { PARSER_VERSION } from '../core/version';
import { ingestFromOpfs } from '../ingestService';
import { ensureLatestParserVersion } from '../parserClient';
import { TxtParser } from '../txtParser';

const store = new IndexedDBFallbackFileStore();
const source = { relativePath: 'local/title.txt', fileName: 'title.txt', opfsKey: 'raw-title' };

beforeEach(async () => {
  setPlatformFileStore(store);
  await clearFolioDBDataForTests();
});
afterEach(() => vi.restoreAllMocks());

async function importText(cacheOnly = false) {
  await store.writeBytes(source.opfsKey, new TextEncoder().encode('First paragraph.\n\nEnd.'));
  const result = await ingestFromOpfs({ ...source, cachedWithoutReading: cacheOnly }, store);
  if (result.kind !== 'book') throw new Error('Expected book');
  return result.metadata;
}

it.each([undefined, 1, PARSER_VERSION])(
  'checks parser version %s against the live cache',
  async (version) => {
    const before = { ...(await importText()), parserVersion: version };
    await putBookMetadata(before);
    const parse = vi.spyOn(TxtParser.prototype, 'ingest');
    const [book, same] = await Promise.all([
      ensureLatestParserVersion(before),
      ensureLatestParserVersion(before),
    ]);
    expect(book).toEqual(same);
    expect(book.parserVersion).toBe(PARSER_VERSION);
    expect(await ensureLatestParserVersion(before)).toEqual(book);
    expect(parse).toHaveBeenCalledTimes(version === PARSER_VERSION ? 0 : 1);
  }
);

it.each(['missing', 'corrupt'])(
  'repairs %s eager rows at the same version without opening a download',
  async (kind) => {
    const book = await importText(true);
    const chapter = (await getChapter(book.pathHash, 0))!;
    if (kind === 'missing') await (await getFolioDB()).delete('chapters', [book.pathHash, 0]);
    else await putChaptersBatch([{ ...chapter, html: '' }]);
    const parse = vi.spyOn(TxtParser.prototype, 'ingest');
    const updated = await ensureLatestParserVersion(book);
    expect(updated.cachedWithoutReading).toBe(true);
    expect(await getChapter(book.pathHash, 0)).toEqual(chapter);
    expect(parse).toHaveBeenCalledTimes(1);
  }
);

it.each([1, PARSER_VERSION, PARSER_VERSION + 1])(
  'applies a newer TXT choice independently at version %s',
  async (parserVersion) => {
    const book = { ...(await importText()), parserVersion };
    await putBookMetadata(book);
    await putPersistedProgressIndex([
      {
        bookId: 'book',
        contentHash: book.contentHash!,
        pathSuffix: book.relativePath,
        fileName: book.fileName,
        format: 'txt',
        p: 0,
        t: 1,
        textEncoding: 'windows-1251',
        textEncodingUpdatedAt: 10,
      },
    ]);
    const parse = vi.spyOn(TxtParser.prototype, 'ingest');
    const current = await ensureLatestParserVersion(book);
    if (parserVersion > PARSER_VERSION) {
      expect(current).toEqual(book);
      expect(parse).not.toHaveBeenCalled();
    } else {
      expect(current).toMatchObject({
        parserVersion: PARSER_VERSION,
        textEncoding: 'windows-1251',
      });
      expect(parse).toHaveBeenCalledTimes(1);
    }
  }
);

it.each(['epub', 'pdf', 'djvu'] as const)(
  'leaves a valid cold %s at the installed version',
  async (format) => {
    const book = { ...(await importText()), format, djvuOutlineChecked: true };
    await putBookMetadata(book);
    await (await getFolioDB()).delete('chapters', [book.pathHash, 0]);
    const read = vi.spyOn(store, 'getFile');
    expect(await ensureLatestParserVersion(book)).toEqual(book);
    expect(read).not.toHaveBeenCalled();
  }
);

it('retains readable rows after failed parsing, then rejects an evicted edition', async () => {
  const book = { ...(await importText()), parserVersion: 1 };
  await putBookMetadata(book);
  const onFailure = vi.fn();
  const parse = vi.spyOn(TxtParser.prototype, 'ingest').mockRejectedValueOnce(new Error('Broken'));
  expect(await ensureLatestParserVersion(book, { onFailure })).toEqual(book);
  expect(onFailure).toHaveBeenCalledTimes(1);
  parse.mockImplementationOnce(async () => {
    await (await getFolioDB()).delete('books', book.pathHash);
    throw new Error('Interrupted');
  });
  await expect(ensureLatestParserVersion(book, { onFailure })).rejects.toThrow(
    'Cached book removed'
  );
  expect(await getBookMetadata(book.pathHash)).toBeUndefined();
});

it('retains the cache while a source replacement is still pending', async () => {
  const old = { ...(await importText()), parserVersion: 1 };
  await putBookMetadata(old);
  const parse = vi.spyOn(TxtParser.prototype, 'ingest');
  await expect(
    ensureLatestParserVersion(old, { beforeRefresh: async () => false })
  ).resolves.toEqual(old);
  expect(parse).not.toHaveBeenCalled();
});
