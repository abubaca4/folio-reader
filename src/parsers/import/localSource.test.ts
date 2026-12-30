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
import { syntheticWord6 } from '../legacyWord/doc/docFixture';
import { importBookStream, importArchiveEntryFromOpfs, importBookFromOpfsFile } from './client';
import { importStoredSource, releaseUnownedSource } from './localSource';
import { getUnsupportedFormat } from './bookParseError';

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

it.each(['old.doc', 'old.txt', 'old.zip', 'old.bin'])(
  'identifies Word 6 before parsing %s and releases the rejected source',
  async (fileName) => {
    const word6 = new Uint8Array(32);
    word6.set([0xdc, 0xa5, 0x65, 0x00]);
    await expect(
      importBookStream({
        fileName,
        relativePath: `local/${fileName}`,
        stream: new Blob([word6]).stream(),
      })
    ).rejects.toMatchObject({ format: 'Microsoft Word 6.0' });
    expect(await listBooks()).toEqual([]);
    expect(await store.listKeys()).toEqual([]);
  }
);

it('imports contiguous Word 6 DOC through the source signature check', async () => {
  const blob = await syntheticWord6();
  const result = await importBookStream({
    fileName: 'book.DOC',
    relativePath: 'local/book.DOC',
    stream: blob.stream(),
  });
  if (result.kind !== 'book') throw new Error('Expected book');
  expect(result.metadata).toMatchObject({ title: 'book', format: 'doc', totalChars: 5 });
  expect((await getChapter(result.metadata.pathHash, 0))?.html).toBe('<p data-block="0">Книга</p>');
});

async function fb3Package(withTextMember = false) {
  const zip = new ZipWriter(new BlobWriter());
  await zip.add(
    'fb3/description.xml',
    new TextReader(`
      <fb3-description xmlns="http://www.fictionbook.org/FictionBook3/description">
        <title><main>Example</main></title>
        <fb3-relations><subject link="co_author"><title><main>A. Writer</main></title></subject></fb3-relations>
        <fb3-classification><class>essay</class><subject>books</subject></fb3-classification>
        <written><date value="2003-01-02">2003</date></written>
        <paper-publish-info title="Example" year="2004"><sequence>Print series</sequence></paper-publish-info>
        <annotation><p>First &amp; second.</p><p><strong>Synopsis &lt;example&gt;.</strong></p></annotation>
      </fb3-description>`)
  );
  await zip.add(
    'fb3/body.xml',
    new TextReader(
      '<fb3-body xmlns="http://www.fictionbook.org/FictionBook3/body"><section id="begin"><p>Text</p></section></fb3-body>'
    )
  );
  if (withTextMember) await zip.add('notes.txt', new TextReader('<html>This is literal text'));
  return zip.close();
}

it('imports and publishes an FB3 package named with its supported suffix', async () => {
  const blob = await fb3Package();
  const result = await importBookStream({
    fileName: 'book.FB3',
    relativePath: 'local/book.FB3',
    stream: blob.stream(),
  });
  if (result.kind !== 'book') throw new Error('Expected book');
  expect(result.metadata).toMatchObject({
    format: 'fb3',
    title: 'Example',
    authors: ['A. Writer'],
    genres: ['essay', 'books'],
    year: '2004',
    series: 'Print series',
    annotation: 'First &amp; second.<br>Synopsis &lt;example&gt;.',
  });
  expect((await getChapter(result.metadata.pathHash, 0))?.html).toContain('>Text</p>');
});

it.each(['old.txt', 'old.zip'])('identifies an FB3 package named %s', async (fileName) => {
  const blob = await fb3Package();
  await expect(
    importBookStream({
      fileName,
      relativePath: `local/${fileName}`,
      stream: blob.stream(),
    })
  ).rejects.toMatchObject({ format: 'FictionBook 3 (FB3)' });
});

it('preserves selected archive members containing literal HTML', async () => {
  const blob = await fb3Package(true);
  const opfsKey = 'mixed-package';
  await store.writeFromStream(opfsKey, blob.stream());
  const result = await importBookFromOpfsFile({
    ...source,
    opfsKey,
    archiveEntryIndex: 2,
  });
  expect(result.kind).toBe('book');
  if (result.kind !== 'book') return;
  expect(result.metadata.fileName).toBe('notes.txt');
  expect((await getChapter(result.metadata.pathHash, 0))?.html).toContain('&lt;html&gt;');
});

it.each(['TPZ0 is the signature', 'BZh9 begins the stream', 'ITOLITLS identifies an ebook'])(
  'opens TXT with a printable signature lookalike: %s',
  async (line) => {
    const opfsKey = 'plain-text';
    await store.writeFromStream(opfsKey, new Blob([line]).stream());
    const result = await importBookFromOpfsFile({
      fileName: 'notes.txt',
      relativePath: 'local/notes.txt',
      opfsKey,
    });
    expect(result.kind).toBe('book');
    if (result.kind !== 'book') return;
    expect((await getChapter(result.metadata.pathHash, 0))?.html).toContain(line);
  }
);

it('keeps the generic error when no signature is proven', async () => {
  const zip = new ZipWriter(new BlobWriter());
  await zip.add('data.bin', new TextReader('raw data'));
  const blob = await zip.close();
  await expect(importBookStream({ ...source, stream: blob.stream() })).rejects.toThrow(
    'contains no supported books'
  );
  const fileName = 'named.mobi';
  const error = await importBookStream({
    fileName,
    relativePath: `local/${fileName}`,
    stream: new Blob(['unknown data']).stream(),
  }).catch((failure: unknown) => failure);
  expect(error).toEqual(new Error('Unsupported book format: named.mobi'));
  expect(getUnsupportedFormat(error)).toBeUndefined();
});
