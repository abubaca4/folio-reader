import 'fake-indexeddb/auto';
import { getPlatform, setPlatformFileStore } from '@/platform';
import {
  getAsset,
  getBookChapters,
  getBookMetadata,
  IndexedDBFallbackFileStore,
} from '@/storage/db';
import { BlobReader, BlobWriter, TextReader, ZipReader, ZipWriter } from '@zip.js/zip.js';
import { beforeEach, expect, it, vi } from 'vitest';
import { parserVersion } from '../core/parserVersion';
import { readEntryText } from '../packages/epubEntries';
import { readZipEntryBlob } from '../packages/zipReader';
import { importBookStream } from '../import/client';
import { loadEpubChapter } from './chapter';
import { EpubParser } from './epubParser';
import { scanEpubChaptersForSearch } from './search';

vi.mock('../packages/epubEntries', { spy: true });
vi.mock('../packages/zipReader', { spy: true });

beforeEach(() => vi.clearAllMocks());

const container =
  '<container><rootfiles><rootfile full-path="/OPS/book.opf"/></rootfiles></container>';
const opf = `<package xmlns:dc="http://purl.org/dc/elements/1.1/">
  <metadata>
    <dc:title>  Flight &amp; Landing </dc:title><dc:title>Second title</dc:title>
    <dc:creator> A. Writer </dc:creator><dc:creator>B. Writer</dc:creator>
    <dc:language>ru_RU</dc:language><dc:date>2001-02-03T00:00:00Z</dc:date>
    <dc:subject> Travel </dc:subject><dc:description> Introduction </dc:description>
    <meta property="belongs-to-collection">Journeys</meta>
    <meta name="cover" content="alternate"/>
  </metadata>
  <manifest>
    <item id="first" href="Text/first.xhtml"/>
    <item id="appendix" href="Text/appendix.xhtml"/>
    <item id="second" href="Text/second%20chapter.xhtml"/>
    <item id="cover" href="Cover.png" properties="cover-image"/>
    <item id="alternate" href="Body.png"/>
    <item id="nav" href="nav.xhtml" properties="nav"/>
    <item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>
  </manifest>
  <spine toc="ncx">
    <itemref idref="first"/><itemref idref="appendix" linear="no"/>
    <itemref idref="unknown"/><itemref idref="second"/>
  </spine>
</package>`;
const nav = `<html xmlns:epub="http://www.idpf.org/2007/ops"><body>
  <nav epub:type="landmarks"><ol><li><a href="Text/appendix.xhtml">Appendix</a></li></ol></nav>
  <nav epub:type="toc"><ol><li><a href="Text/first.xhtml#intro">Flight</a>
    <ol><li><a href="text/second%20chapter.xhtml#arrival">Landing <em>and arrival</em></a></li></ol>
  </li></ol></nav>
</body></html>`;
const ncx = `<ncx><navMap>
  <navPoint id="flight"><navLabel><text>Flight</text></navLabel><content src="Text/first.xhtml#intro"/>
    <navPoint><navLabel><text>Landing and arrival</text></navLabel>
      <content src="text/second%20chapter.xhtml#arrival"/>
    </navPoint>
  </navPoint>
</navMap></ncx>`;

async function fixture(fileName: string, navXml = nav, ncxXml = ncx, opfXml = opf) {
  const zip = new ZipWriter(new BlobWriter(), { useWebWorkers: false });
  const entries = {
    'META-INF/CONTAINER.XML': container,
    'OPS/book.opf': opfXml,
    'OPS/nav.xhtml': navXml,
    'OPS/toc.ncx': ncxXml,
    'OPS/Text/first.xhtml':
      '<html><body><p>Short chapter</p><img src="../Body.png"/><img src="../Second.png"/></body></html>',
    'OPS/Text/second%20chapter.xhtml': 'x'.repeat(1600),
    'OPS/Cover.png': 'cover',
    'OPS/Body.png': 'body image',
    'OPS/Second.png': 'second body image',
  };
  for (const [path, data] of Object.entries(entries)) {
    if (data) await zip.add(path, new TextReader(data));
  }
  const blob = await zip.close();
  return {
    blob,
    fileName,
    fileSize: blob.size,
    pathHash: fileName,
    relativePath: fileName,
    cachedWithoutReading: true,
    contentHash: 'source-hash',
  };
}

function expectNestedToc(toc: unknown, ids: string[]) {
  expect(toc).toEqual([
    {
      id: ids[0],
      title: 'Flight',
      chapterIndex: 0,
      anchorId: 'intro',
      children: [
        {
          id: ids[1],
          title: 'Landing and arrival',
          chapterIndex: 1,
          anchorId: 'arrival',
          children: [],
        },
      ],
    },
  ]);
}

function textReads() {
  return vi.mocked(readEntryText).mock.calls.map(([entry]) => entry.filename);
}

it('reads package metadata, NAV and the selected cover while leaving the body compressed', async () => {
  const ctx = await fixture('package.epub');
  const book = await new EpubParser().parse(ctx);
  expect(book).toMatchObject({
    title: 'Flight & Landing',
    authors: ['A. Writer', 'B. Writer'],
    language: 'ru',
    year: '2001-02-03',
    series: 'Journeys',
    genres: ['Travel'],
    annotation: 'Introduction',
    chapterCount: 2,
    chapterWeights: [400, 880],
    totalChars: 1280,
    spineHrefs: ['OPS/Text/first.xhtml', 'OPS/Text/second chapter.xhtml'],
    epubOpfDir: 'OPS',
    coverAssetId: 'OPS/Cover.png',
    lastOpenedAt: 0,
    contentHash: 'source-hash',
    parserVersion: parserVersion('epub'),
  });
  expect(book.chapterIds).toEqual(book.spineHrefs);
  expectNestedToc(book.toc, ['epub-toc-0', 'epub-toc-1']);
  expect(textReads()).toEqual(['META-INF/CONTAINER.XML', 'OPS/book.opf', 'OPS/nav.xhtml']);
  expect(vi.mocked(readZipEntryBlob).mock.calls.map(([entry]) => entry.filename)).toEqual([
    'OPS/Cover.png',
  ]);
  expect(await getAsset(ctx.pathHash, 'OPS/Cover.png')).toMatchObject({ mimeType: 'image/png' });
  expect(await getBookChapters(ctx.pathHash)).toEqual([]);
  expect(await getBookMetadata(ctx.pathHash)).toBeUndefined();
});

it('falls back to nested NCX entries when NAV has no TOC links', async () => {
  const ctx = await fixture('ncx.epub', '<html><body/></html>');
  const book = await new EpubParser().ingest(ctx);
  expectNestedToc(book.toc, ['flight', 'ncx-0']);
  expect(textReads()).toEqual([
    'META-INF/CONTAINER.XML',
    'OPS/book.opf',
    'OPS/nav.xhtml',
    'OPS/toc.ncx',
  ]);
  expect(await getBookMetadata(ctx.pathHash)).toEqual(book);
});

it('publishes the first image before inflating the next and then caches the chapter', async () => {
  const ctx = await fixture('chapter-images.epub');
  const fileStore = new IndexedDBFallbackFileStore();
  await fileStore.writeFromStream(ctx.pathHash, ctx.blob.stream());
  const book = await new EpubParser().ingest({ ...ctx, opfsKey: ctx.pathHash });
  vi.clearAllMocks();
  const { readZipEntryBlob: readImage } =
    await vi.importActual<typeof import('../packages/zipReader')>('../packages/zipReader');
  vi.mocked(readZipEntryBlob)
    .mockImplementationOnce(readImage)
    .mockImplementationOnce(async (entry, mime) => {
      expect(await getAsset(book.pathHash, 'OPS/Body.png')).toBeDefined();
      expect(await getBookChapters(book.pathHash)).toEqual([]);
      return readImage(entry, mime);
    });

  const chapter = await loadEpubChapter(book, 0, fileStore);
  expect(textReads()).toEqual(['OPS/Text/first.xhtml']);
  expect(vi.mocked(readZipEntryBlob).mock.calls.map(([entry]) => entry.filename)).toEqual([
    'OPS/Body.png',
    'OPS/Second.png',
  ]);
  expect(await getAsset(book.pathHash, 'OPS/Second.png')).toBeDefined();
  expect(await getBookChapters(book.pathHash)).toEqual([chapter]);
});

it('passes cancellation to the XHTML reader and stops the scan without publishing', async () => {
  const ctx = await fixture('cancel-search.epub');
  const fileStore = new IndexedDBFallbackFileStore();
  await fileStore.writeFromStream(ctx.pathHash, ctx.blob.stream());
  const book = await new EpubParser().ingest({ ...ctx, opfsKey: ctx.pathHash });
  vi.clearAllMocks();
  const controller = new AbortController();
  vi.mocked(readEntryText).mockImplementationOnce(async (_entry, signal) => {
    expect(signal).toBe(controller.signal);
    controller.abort();
    signal?.throwIfAborted();
    return '<body><p>Unwanted result</p></body>';
  });
  const onChapter = vi.fn();

  await scanEpubChaptersForSearch(book, 0, onChapter, controller.signal, fileStore);
  expect(textReads()).toEqual(['OPS/Text/first.xhtml']);
  expect(onChapter).not.toHaveBeenCalled();
  expect(readZipEntryBlob).not.toHaveBeenCalled();
  expect(await getBookChapters(book.pathHash)).toEqual([]);
});

it('cancels extraction of a ZIP-wrapped EPUB and closes the outer readers', async () => {
  const ctx = await fixture('wrapped-search.epub');
  const archiveInnerPath = 'books/member.epub';
  const zip = new ZipWriter(new BlobWriter(), { useWebWorkers: false });
  await zip.add(archiveInnerPath, new BlobReader(ctx.blob));
  const fileStore = new IndexedDBFallbackFileStore();
  await fileStore.writeFromStream(ctx.pathHash, (await zip.close()).stream());
  const book = await new EpubParser().ingest({ ...ctx, opfsKey: ctx.pathHash, archiveInnerPath });
  vi.clearAllMocks();

  const controller = new AbortController();
  const close = vi.spyOn(ZipReader.prototype, 'close');
  const onChapter = vi.fn();
  const onExtract = vi.fn();
  const { readZipEntryBlob: readBlob } =
    await vi.importActual<typeof import('../packages/zipReader')>('../packages/zipReader');
  vi.mocked(readZipEntryBlob).mockImplementationOnce((entry, mime, signal) => {
    const getData = entry.getData.bind(entry);
    vi.spyOn(entry, 'getData').mockImplementationOnce((writer, options) => {
      onExtract(entry.filename, options?.signal);
      controller.abort();
      return getData(writer, options);
    });
    return readBlob(entry, mime, signal);
  });

  try {
    await scanEpubChaptersForSearch(book, 0, onChapter, controller.signal, fileStore);
    expect(onExtract).toHaveBeenCalledExactlyOnceWith(archiveInnerPath, controller.signal);
    expect(close).toHaveBeenCalledTimes(2);
    expect(textReads()).toEqual([]);
    expect(onChapter).not.toHaveBeenCalled();
    expect(await getBookChapters(book.pathHash)).toEqual([]);
  } finally {
    close.mockRestore();
  }
});

it('falls back to the linear spine when navigation entries are missing', async () => {
  const ctx = await fixture('spine.epub', '', '');
  const book = await new EpubParser().parse(ctx);
  expect(book.toc).toEqual([
    { id: 'spine-toc-0', title: 'first.xhtml', chapterIndex: 0, children: [] },
    { id: 'spine-toc-1', title: 'second chapter.xhtml', chapterIndex: 1, children: [] },
  ]);
  expect(textReads()).toEqual(['META-INF/CONTAINER.XML', 'OPS/book.opf']);
});

it('rejects packages without a usable linear spine before reading the cover', async () => {
  const ctx = await fixture(
    'empty.epub',
    nav,
    ncx,
    opf.replace(/<spine[^]*?<\/spine>/, '<spine/>')
  );
  await expect(new EpubParser().parse(ctx)).rejects.toThrow('no linear spine entries');
  expect(textReads()).toEqual(['META-INF/CONTAINER.XML', 'OPS/book.opf']);
  expect(readZipEntryBlob).not.toHaveBeenCalled();
});

it('preserves the prior readable edition when the replacement spine is entirely non-linear', async () => {
  const previousFileStore = getPlatform().fileStore;
  const fileStore = new IndexedDBFallbackFileStore();
  setPlatformFileStore(fileStore);
  try {
    const source = await fixture('replacement.epub');
    const { fileName, relativePath } = source;
    const importEdition = (blob: Blob) =>
      importBookStream({ fileName, relativePath, stream: blob.stream() });
    const initial = await importEdition(source.blob);
    if (initial.kind !== 'book') throw new Error('Expected the readable edition');
    const book = initial.metadata;
    const originalKeys = await fileStore.listKeys();
    const nonLinearOpf = opf.replace(
      /<itemref idref="(first|second)"\/>/g,
      '<itemref idref="$1" linear="no"/>'
    );
    const invalid = await fixture(fileName, nav, ncx, nonLinearOpf);
    vi.clearAllMocks();

    await expect(importEdition(invalid.blob)).rejects.toThrow('no linear spine entries');
    expect(textReads()).toEqual(['META-INF/CONTAINER.XML', 'OPS/book.opf']);
    expect(readZipEntryBlob).not.toHaveBeenCalled();
    expect(await getBookMetadata(book.pathHash)).toEqual(book);
    expect(await fileStore.listKeys()).toEqual(originalKeys);
    expect((await loadEpubChapter(book, 0, fileStore)).html).toContain('Short chapter');
  } finally {
    setPlatformFileStore(previousFileStore);
  }
});
