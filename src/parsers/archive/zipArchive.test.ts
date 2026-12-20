import 'fake-indexeddb/auto';
import { BlobReader, BlobWriter, TextReader, Uint8ArrayReader, ZipWriter } from '@zip.js/zip.js';
import { beforeEach, expect, it } from 'vitest';
import {
  getBookMetadata,
  getPersistedProgressIndex,
  IndexedDBFallbackFileStore,
} from '@/storage/db';
import { upsertLocalProgressIndexForBook } from '@/sync';
import { computePathHash, normalizeRelativePath } from '@/utils/pathHash';
import { ingestFromOpfs } from '../import/ingest';
import { resetTestDatabase } from '@/storage/tests/database';
import { SAMPLE_FB2 } from '../tests/sampleFb2';
import { decodeZipFilename } from './zipArchive';

beforeEach(resetTestDatabase);

it('computes deterministic normalized pathHash independent of file content', async () => {
  expect(normalizeRelativePath('/SciFi\\Dune.epub/')).toBe('SciFi/Dune.epub');
  const h1 = await computePathHash('/SciFi\\archive.zip::inner/book.fb2');
  const h2 = await computePathHash('SciFi/archive.zip::inner/book.fb2');
  expect(h1).toBe(h2);
  expect(h1).toMatch(/^[0-9a-f]{64}$/);
});

it('decodes CP866 and Windows-1251 ZIP filenames in Auto and explicit modes', () => {
  // "Книга.fb2" in CP866: К(0x8A) н(0xAD) и(0xA8) г(0xA3) а(0xA0) .fb2
  const cp866Bytes = new Uint8Array([0x8a, 0xad, 0xa8, 0xa3, 0xa0, 0x2e, 0x66, 0x62, 0x32]);
  expect(decodeZipFilename(cp866Bytes, false, 'cp866')).toBe('Книга.fb2');
  expect(decodeZipFilename(cp866Bytes, false, 'auto')).toBe('Книга.fb2');

  // "Книга.fb2" in Windows-1251: К(0xCA) н(0xED) и(0xE8) г(0xE3) а(0xE0) .fb2
  const win1251Bytes = new Uint8Array([0xca, 0xed, 0xe8, 0xe3, 0xe0, 0x2e, 0x66, 0x62, 0x32]);
  expect(decodeZipFilename(win1251Bytes, false, 'windows-1251')).toBe('Книга.fb2');
  expect(decodeZipFilename(win1251Bytes, false, 'auto')).toBe('Книга.fb2');
});

it('handles single-book and multi-book ZIP archives', async () => {
  const store = new IndexedDBFallbackFileStore();

  // Multi-book ZIP
  const multiWriter = new ZipWriter(new BlobWriter('application/zip'), { useWebWorkers: false });
  await multiWriter.add('a.fb2', new TextReader(SAMPLE_FB2));
  await multiWriter.add(
    'sub/b.fb2',
    new TextReader(SAMPLE_FB2.replace('Starlight Test', 'Book B'))
  );
  const multiZip = await multiWriter.close();
  await store.writeFromStream('raw_multi_zip', multiZip.stream());

  const dirResult = await ingestFromOpfs(
    {
      opfsKey: 'raw_multi_zip',
      relativePath: 'local/bundle.zip',
      fileName: 'bundle.zip',
    },
    store
  );

  expect(dirResult.kind).toBe('archive-directory');
  if (dirResult.kind !== 'archive-directory') return;
  expect(dirResult.entries).toHaveLength(2);

  // Pick second entry
  const second = dirResult.entries[1]!;
  const bookResult = await ingestFromOpfs(
    {
      opfsKey: dirResult.opfsKey,
      relativePath: 'local/bundle.zip',
      fileName: 'bundle.zip',
      archiveEntryIndex: second.entryIndex,
    },
    store
  );
  expect(bookResult.kind).toBe('book');
  if (bookResult.kind !== 'book') return;
  expect(bookResult.metadata.title).toBe('Book B');
  expect(bookResult.metadata.relativePath).toBe(`local/bundle.zip::${second.decodedPath}`);
  expect(await getBookMetadata(bookResult.metadata.pathHash)).toBeDefined();

  // Test reading BlobReader works seamlessly
  expect(new BlobReader(multiZip)).toBeDefined();
});

it('stores compressed archive container size for single-book .fb2.zip in BookMetadata and progressIndex', async () => {
  const store = new IndexedDBFallbackFileStore();
  // Repeating text compresses dramatically smaller than raw XML bytes
  const innerXml = `<?xml version="1.0" encoding="utf-8"?>
<FictionBook xmlns="http://www.gribuser.ru/xml/fictionbook/2.0">
  <description>
    <title-info>
      <author><first-name>Zip</first-name><last-name>Tester</last-name></author>
      <book-title>Compressed Size Book</book-title>
    </title-info>
  </description>
  <body><section><title><p>One</p></title><p>${'Compressed archive test paragraph. '.repeat(250)}</p></section></body>
</FictionBook>`;
  const innerBytes = new TextEncoder().encode(innerXml);

  const writer = new ZipWriter(new BlobWriter('application/zip'));
  await writer.add('inner_book.fb2', new Uint8ArrayReader(innerBytes), { level: 9 });
  const zipBlob = await writer.close();
  const zipBytes = new Uint8Array(await zipBlob.arrayBuffer());
  expect(zipBytes.byteLength).toBeLessThan(innerBytes.byteLength);

  await store.writeBytes('raw_compressed_fb2zip', zipBytes);
  const res = await ingestFromOpfs(
    {
      opfsKey: 'raw_compressed_fb2zip',
      relativePath: 'local/compressed.fb2.zip',
      fileName: 'compressed.fb2.zip',
    },
    store
  );
  expect(res.kind).toBe('book');
  if (res.kind === 'book') {
    expect(res.metadata.fileSize).toBe(zipBytes.byteLength);
    expect(res.metadata.fileSize).not.toBe(innerBytes.byteLength);
    await upsertLocalProgressIndexForBook(res.metadata, undefined);
    const idx = await getPersistedProgressIndex();
    const entry = idx.find((e) => e.pathSuffix.includes('compressed.fb2.zip'));
    expect(entry?.fileSize).toBe(zipBytes.byteLength);
  }
});
