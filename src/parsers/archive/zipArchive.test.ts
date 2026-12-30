import 'fake-indexeddb/auto';
import { crc32 } from 'node:zlib';
import { BlobReader, BlobWriter, TextReader, Uint8ArrayReader, ZipWriter } from '@zip.js/zip.js';
import iconv from 'iconv-lite';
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
import { decodeZipFilename, inspectZipArchive } from './zipArchive';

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

it.each([
  {
    name: 'мама.fb2',
    bytes: [0xec, 0xe0, 0xec, 0xe0],
    wrongCodepage: 'cp866',
    wrongName: 'ьрьр.fb2',
  },
  {
    name: 'русь.fb2',
    bytes: [0xe0, 0xe3, 0xe1, 0xec],
    wrongCodepage: 'windows-1251',
    wrongName: 'агбм.fb2',
  },
] as const)(
  'uses Cyrillic letter pairs in Auto for $name',
  ({ name, bytes, wrongCodepage, wrongName }) => {
    const filename = new Uint8Array([...bytes, 0x2e, 0x66, 0x62, 0x32]);
    expect(decodeZipFilename(filename, false, 'auto')).toBe(name);
    expect(decodeZipFilename(filename, false, wrongCodepage)).toBe(wrongName);
  }
);

it('preserves UTF-8 filenames in Auto with or without the ZIP UTF-8 flag', () => {
  const filename = new TextEncoder().encode('мама.fb2');
  expect(decodeZipFilename(filename, true, 'auto')).toBe('мама.fb2');
  expect(decodeZipFilename(filename, false, 'auto')).toBe('мама.fb2');
  expect(decodeZipFilename(filename, false, 'utf-8')).toBe('мама.fb2');
});

function addLegacyName(
  writer: ZipWriter<Blob>,
  name: string,
  filename: Uint8Array,
  unicodePathExtra?: Uint8Array
) {
  return writer.add(name, new TextReader(SAMPLE_FB2), {
    useUnicodeFileNames: false,
    encodeText: (_, type) => (type === 'filename' ? filename : undefined),
    extraField: unicodePathExtra && new Map([[0x7075, unicodePathExtra]]),
  });
}

async function zipWithLegacyName(filename: Uint8Array, utf8Name?: string) {
  const writer = new ZipWriter(new BlobWriter('application/zip'), { useWebWorkers: false });
  await addLegacyName(writer, 'legacy.fb2', filename);
  if (utf8Name) {
    await writer.add(utf8Name, new TextReader(SAMPLE_FB2.replace('Starlight Test', 'UTF-8 Book')));
  }
  return writer.close();
}

function unicodePathExtra(
  rawFilename: Uint8Array,
  path: string | Uint8Array,
  { version = 1, validCrc = true } = {}
) {
  const pathBytes = typeof path === 'string' ? new TextEncoder().encode(path) : path;
  const extra = new Uint8Array(5 + pathBytes.length);
  extra[0] = version;
  new DataView(extra.buffer).setUint32(1, crc32(rawFilename) + Number(!validCrc), true);
  extra.set(pathBytes, 5);
  return extra;
}

it('uses a verified Unicode Path label while reopening the historically decoded member', async () => {
  const writer = new ZipWriter(new BlobWriter('application/zip'), { useWebWorkers: false });
  const legacyName = 'Книга.fb2';
  const rawFilename = iconv.encode(legacyName, 'cp866');
  const archiveInnerPath = '�����.fb2';
  const fileName = 'Лесная сказка.fb2';
  const displayPath = `Сборник/${fileName}`;
  await addLegacyName(
    writer,
    'legacy.fb2',
    rawFilename,
    unicodePathExtra(rawFilename, displayPath)
  );
  const zip = await writer.close();
  expect(await inspectZipArchive(zip)).toMatchObject([
    { decodedPath: archiveInnerPath, displayPath, fileName },
  ]);
  const [manual] = await inspectZipArchive(zip, 'cp866');
  expect(manual).toMatchObject({ decodedPath: legacyName, fileName: legacyName });
  expect(manual?.displayPath).toBeUndefined();

  const store = new IndexedDBFallbackFileStore();
  await store.writeFromStream('raw_unicode_zip', zip.stream());
  const relativePath = `local/unicode.zip::${archiveInnerPath}`;
  const result = await ingestFromOpfs(
    {
      opfsKey: 'raw_unicode_zip',
      relativePath,
      fileName: 'unicode.zip',
      archiveInnerPath,
      requireExactArchiveMember: true,
    },
    store
  );
  expect(result).toMatchObject({
    kind: 'book',
    metadata: {
      title: 'Starlight Test',
      fileName,
      archiveInnerPath,
      archiveDisplayPath: displayPath,
      relativePath,
      pathHash: await computePathHash(relativePath),
    },
  });
});

it.each([
  ['wrong CRC', { validCrc: false }],
  ['unsupported version', { version: 2 }],
] as const)('uses ordinary Auto decoding for a Unicode Path with %s', async (_, validity) => {
  const writer = new ZipWriter(new BlobWriter('application/zip'), { useWebWorkers: false });
  const legacyName = 'Книга.fb2';
  const rawFilename = iconv.encode(legacyName, 'cp866');
  await addLegacyName(
    writer,
    'legacy.fb2',
    rawFilename,
    unicodePathExtra(rawFilename, 'Сказка.fb2', validity)
  );
  const [entry] = await inspectZipArchive(await writer.close());
  expect(entry).toMatchObject({ decodedPath: legacyName, fileName: legacyName });
  expect(entry?.displayPath).toBeUndefined();
});

it.each([
  ['malformed UTF-8', Uint8Array.of(0xff, 0x2e, 0x66, 0x62, 0x32)],
  ['a control character', 'Сказка\x07.fb2'],
] as const)(
  'falls back to the legacy display name if Unicode Path contains %s',
  async (_, path) => {
    const writer = new ZipWriter(new BlobWriter('application/zip'), { useWebWorkers: false });
    const legacyName = 'Книга.fb2';
    const rawFilename = iconv.encode(legacyName, 'cp866');
    await addLegacyName(writer, 'legacy.fb2', rawFilename, unicodePathExtra(rawFilename, path));
    expect(await inspectZipArchive(await writer.close())).toMatchObject([
      { decodedPath: '�����.fb2', displayPath: legacyName, fileName: legacyName },
    ]);
  }
);

it('keeps the original paths when Unicode Path labels collide or change formats', async () => {
  const writer = new ZipWriter(new BlobWriter('application/zip'), { useWebWorkers: false });
  const paths = ['legacy.fb2', 'other.fb2', 'third.fb2'];
  for (const [i, path] of paths.entries()) {
    const rawFilename = new TextEncoder().encode(path);
    const displayPath = i === 2 ? 'Сказка.txt' : 'Сказка.fb2';
    await addLegacyName(writer, path, rawFilename, unicodePathExtra(rawFilename, displayPath));
  }
  const entries = await inspectZipArchive(await writer.close());
  expect(
    entries.map(({ decodedPath, displayPath, fileName }) => [decodedPath, displayPath, fileName])
  ).toEqual(paths.map((path) => [path, undefined, path]));
});

it('displays the improved Auto name while retaining the historical member path', async () => {
  const zip = await zipWithLegacyName(iconv.encode('мама.fb2', 'windows-1251'));
  expect(await inspectZipArchive(zip)).toMatchObject([
    { decodedPath: 'ьрьр.fb2', displayPath: 'мама.fb2', fileName: 'мама.fb2' },
  ]);
});

it('keeps distinct labels and extracts both books by their paths when Auto labels collide', async () => {
  const zip = await zipWithLegacyName(iconv.encode('мама.fb2', 'windows-1251'), 'мама.fb2');
  const entries = await inspectZipArchive(zip);
  expect(
    entries.map(({ decodedPath, displayPath, fileName }) => [decodedPath, displayPath, fileName])
  ).toEqual([
    ['ьрьр.fb2', undefined, 'ьрьр.fb2'],
    ['мама.fb2', undefined, 'мама.fb2'],
  ]);

  const store = new IndexedDBFallbackFileStore();
  await store.writeFromStream('raw_mixed_zip', zip.stream());
  for (const [archiveInnerPath, title] of [
    ['ьрьр.fb2', 'Starlight Test'],
    ['мама.fb2', 'UTF-8 Book'],
  ] as const) {
    const result = await ingestFromOpfs(
      {
        opfsKey: 'raw_mixed_zip',
        relativePath: 'local/mixed.zip',
        fileName: 'mixed.zip',
        archiveInnerPath,
      },
      store
    );
    expect(result).toMatchObject({
      kind: 'book',
      metadata: { title, archiveInnerPath, relativePath: `local/mixed.zip::${archiveInnerPath}` },
    });
  }
});

it.each([
  ['windows-1252', 'Café.fb2'],
  ['windows-1250', 'Zażółć gęślą jaźń.fb2'],
  ['koi8-r', 'Война и мир.fb2'],
  ['shift_jis', 'こころ.fb2'],
  ['gb18030', '三国演义.fb2'],
  ['big5', '紅樓夢.fb2'],
  ['euc-kr', '한국어.fb2'],
  ['windows-1253', 'Ελληνικά.fb2'],
  ['windows-1255', 'שלום עולם.fb2'],
  ['windows-1256', 'اللغة العربية.fb2'],
  ['windows-874', 'ภาษาไทย.fb2'],
] as const)(
  'decodes a single %s book name in Auto and explicit modes',
  async (encoding, fileName) => {
    const zip = await zipWithLegacyName(iconv.encode(fileName, encoding));
    expect(await inspectZipArchive(zip)).toMatchObject([{ fileName, displayPath: fileName }]);
    expect(await inspectZipArchive(zip, encoding)).toMatchObject([
      { fileName, decodedPath: fileName },
    ]);
  }
);

it('decodes ISO-2022-JP filename escape sequences while keeping the saved Auto path', async () => {
  const escapedName = '\x1b$BF|K\\8l\x1b(B.fb2';
  const rawFilename = new TextEncoder().encode(escapedName);
  const zip = await zipWithLegacyName(rawFilename);
  expect(await inspectZipArchive(zip)).toMatchObject([
    {
      fileName: '日本語.fb2',
      decodedPath: escapedName.replace('\\', '/'),
      displayPath: '日本語.fb2',
    },
  ]);
  expect(await inspectZipArchive(zip, 'iso-2022-jp')).toMatchObject([
    { fileName: '日本語.fb2', decodedPath: '日本語.fb2' },
  ]);
  expect(decodeZipFilename(rawFilename, true)).toBe(escapedName);
  expect(decodeZipFilename(rawFilename, true, 'iso-2022-jp')).toBe('日本語.fb2');
});

it('does not replace distinct Auto member paths with duplicate guesses', async () => {
  const name = 'Война и мир.fb2';
  const writer = new ZipWriter(new BlobWriter('application/zip'), { useWebWorkers: false });
  await addLegacyName(writer, 'first.fb2', iconv.encode(name, 'koi8-r'));
  await addLegacyName(writer, 'second.fb2', iconv.encode(name, 'iso-8859-5'));
  const entries = await inspectZipArchive(await writer.close());
  expect(entries).toHaveLength(2);
  expect(entries[0]?.decodedPath).not.toBe(entries[1]?.decodedPath);
  for (const { decodedPath, displayPath, fileName } of entries) {
    expect(displayPath).toBeUndefined();
    expect(fileName).toBe(decodedPath);
    expect(fileName).not.toBe(name);
  }
});

it('reopens a single multilingual book by its saved Auto member path', async () => {
  const zip = await zipWithLegacyName(iconv.encode('Café.fb2', 'windows-1252'));
  const store = new IndexedDBFallbackFileStore();
  await store.writeFromStream('raw_western_zip', zip.stream());
  const archiveInnerPath = 'Cafщ.fb2';
  const relativePath = `local/western.zip::${archiveInnerPath}`;
  const result = await ingestFromOpfs(
    {
      opfsKey: 'raw_western_zip',
      relativePath,
      fileName: 'western.zip',
      archiveInnerPath,
      requireExactArchiveMember: true,
    },
    store
  );
  expect(result).toMatchObject({
    kind: 'book',
    metadata: { title: 'Starlight Test', fileName: 'Café.fb2', archiveInnerPath, relativePath },
  });
});

it('does not infer an encoding from a single ambiguous byte or broken runs', () => {
  const extension = [0x2e, 0x66, 0x62, 0x32];
  const damaged = [0xd4, 0xab, 0xbc, 0x20, ...Array(4).fill([0xb4, 0x2b, 0xa2, 0x20]).flat()];
  for (const [bytes, fallback] of [
    [[0xe9], 'cp866'],
    [damaged, 'windows-1251'],
  ] as const) {
    const rawFilename = Uint8Array.from([...bytes, ...extension]);
    expect(decodeZipFilename(rawFilename, false)).toBe(
      decodeZipFilename(rawFilename, false, fallback)
    );
  }
});

it('retains the old Auto name for filenames above the scoring limit', async () => {
  const folder = 'folder/'.repeat(75);
  const rawFilename = iconv.encode(`${folder}Café.fb2`, 'windows-1252');
  const zip = await zipWithLegacyName(rawFilename);
  expect(await inspectZipArchive(zip)).toMatchObject([
    { fileName: 'Cafщ.fb2', decodedPath: `${folder}Cafщ.fb2` },
  ]);
  expect(await inspectZipArchive(zip, 'windows-1252')).toMatchObject([{ fileName: 'Café.fb2' }]);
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
