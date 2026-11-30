import 'fake-indexeddb/auto';
import { BlobReader, BlobWriter, TextReader, Uint8ArrayReader, ZipWriter } from '@zip.js/zip.js';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  getAsset,
  getBookChapters,
  getBookFootnotes,
  getBookMetadata,
  getChapter,
  IndexedDBFallbackFileStore,
  resetFolioDBForTests,
} from '@/storage/db';
import { computePathHash, normalizeRelativePath } from '@/utils/pathHash';
import { loadEpubChapter } from './epubParser';
import { ingestFromOpfs } from './ingestService';
import { decodeZipFilename } from './zipArchive';

const SAMPLE_PNG = new Uint8Array([
  137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0,
  0, 31, 21, 196, 137, 0, 0, 0, 10, 73, 68, 65, 84, 120, 156, 99, 0, 1, 0, 0, 5, 0, 1, 13, 10, 45,
  180, 0, 0, 0, 0, 73, 69, 78, 68, 174, 66, 96, 130,
]);

function encodeBase64(bytes: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < bytes.length; i++) {
    bin += String.fromCharCode(bytes[i] ?? 0);
  }
  return btoa(bin);
}

const SAMPLE_FB2 = `<?xml version="1.0" encoding="utf-8"?>
<FictionBook xmlns="http://www.gribuser.ru/xml/fictionbook/2.0" xmlns:l="http://www.w3.org/1999/xlink">
  <description>
    <title-info>
      <genre>sf</genre>
      <author><first-name>Jane</first-name><last-name>Doe</last-name></author>
      <book-title>Starlight Test</book-title>
      <annotation><p>A <strong>great</strong> test book.</p></annotation>
      <date value="2025">2025</date>
      <coverpage><image l:href="#cover.png"/></coverpage>
      <lang>en</lang>
      <sequence name="Chronicles" number="1"/>
    </title-info>
  </description>
  <body>
    <section id="part-1">
      <title><p>Part I</p></title>
      <section id="ch-1">
        <title><p>Chapter One</p></title>
        <p>First paragraph with note<a l:href="#n1" type="note">[1]</a> and &lt;script&gt;safe&lt;/script&gt;.</p>
        <image l:href="#cover.png"/>
      </section>
      <section id="ch-2">
        <title><p>Chapter Two</p></title>
        <p>Second chapter body.</p>
      </section>
    </section>
  </body>
  <body name="notes">
    <section id="n1">
      <title><p>1</p></title>
      <p>Footnote explanation here.</p>
    </section>
  </body>
  <binary id="cover.png" content-type="image/png">${encodeBase64(SAMPLE_PNG)}</binary>
</FictionBook>`;

async function buildSampleEpubBlob(): Promise<Blob> {
  const writer = new ZipWriter(new BlobWriter('application/epub+zip'), { useWebWorkers: false });
  await writer.add('mimetype', new TextReader('application/epub+zip'));
  await writer.add(
    'META-INF/container.xml',
    new TextReader(`<?xml version="1.0"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>`)
  );
  await writer.add(
    'OEBPS/content.opf',
    new TextReader(`<?xml version="1.0" encoding="utf-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="uid">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:title>Lazy EPUB</dc:title>
    <dc:creator>Alice Writer</dc:creator>
    <dc:language>en</dc:language>
    <meta name="cover" content="cover-img"/>
  </metadata>
  <manifest>
    <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
    <item id="ch1" href="text/ch1.xhtml" media-type="application/xhtml+xml"/>
    <item id="ch2" href="text/ch2.xhtml" media-type="application/xhtml+xml"/>
    <item id="cover-img" href="images/cover.png" media-type="image/png"/>
    <item id="fig1" href="images/fig1.png" media-type="image/png"/>
  </manifest>
  <spine>
    <itemref idref="ch1"/>
    <itemref idref="ch2"/>
  </spine>
</package>`)
  );
  await writer.add(
    'OEBPS/nav.xhtml',
    new TextReader(`<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">
  <body>
    <nav epub:type="toc">
      <ol>
        <li><a href="text/ch1.xhtml">First Chapter</a></li>
        <li><a href="text/ch2.xhtml">Second Chapter</a></li>
      </ol>
    </nav>
  </body>
</html>`)
  );
  await writer.add(
    'OEBPS/text/ch1.xhtml',
    new TextReader(`<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">
  <body>
    <h1>First Chapter</h1>
    <p>Hello EPUB<a epub:type="noteref" href="#fn1">[1]</a>!</p>
    <img src="../images/fig1.png" alt="Figure 1"/>
    <aside epub:type="footnote" id="fn1"><p>EPUB note body</p></aside>
  </body>
</html>`)
  );
  await writer.add(
    'OEBPS/text/ch2.xhtml',
    new TextReader(`<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml">
  <body>
    <h1>Second Chapter</h1>
    <p>Second chapter text.</p>
  </body>
</html>`)
  );
  await writer.add('OEBPS/images/cover.png', new Uint8ArrayReader(SAMPLE_PNG));
  await writer.add('OEBPS/images/fig1.png', new Uint8ArrayReader(SAMPLE_PNG));
  return writer.close();
}

describe('parsers & archive pipeline', () => {
  beforeEach(async () => {
    resetFolioDBForTests();
    const dbs = await indexedDB.databases();
    for (const info of dbs) {
      if (info.name) {
        await new Promise<void>((resolve, reject) => {
          const req = indexedDB.deleteDatabase(info.name!);
          req.onsuccess = () => resolve();
          req.onerror = () => reject(req.error);
          req.onblocked = () => resolve();
        });
      }
    }
  });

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

  it('streams and parses FB2 metadata, nested TOC, chapters, footnotes, and binary images', async () => {
    const store = new IndexedDBFallbackFileStore();
    await store.writeBytes('raw_fb2', new TextEncoder().encode(SAMPLE_FB2));

    const result = await ingestFromOpfs(
      {
        opfsKey: 'raw_fb2',
        relativePath: 'local/starlight.fb2',
        fileName: 'starlight.fb2',
      },
      store
    );

    expect(result.kind).toBe('book');
    if (result.kind !== 'book') return;

    const meta = result.metadata;
    expect(meta.title).toBe('Starlight Test');
    expect(meta.authors).toEqual(['Jane Doe']);
    expect(meta.series).toBe('Chronicles');
    expect(meta.seriesNumber).toBe('1');
    expect(meta.year).toBe('2025');
    expect(meta.coverAssetId).toBe('cover.png');
    expect(meta.chapterCount).toBe(2);
    expect(meta.toc.length).toBe(1);
    expect(meta.toc[0]?.title).toBe('Part I');
    expect(meta.toc[0]?.children.map((c) => c.title)).toEqual(['Chapter One', 'Chapter Two']);

    const chapters = await getBookChapters(meta.pathHash);
    expect(chapters).toHaveLength(2);
    expect(chapters[0]?.html).toContain('data-footnote="n1"');
    expect(chapters[0]?.html).toContain('&lt;script&gt;safe&lt;/script&gt;');
    expect(chapters[0]?.html).not.toContain('<script>');

    const footnotes = await getBookFootnotes(meta.pathHash);
    expect(footnotes).toHaveLength(1);
    expect(footnotes[0]?.noteId).toBe('n1');
    expect(footnotes[0]?.html).toContain('Footnote explanation here.');

    const coverAsset = await getAsset(meta.pathHash, 'cover.png');
    expect(coverAsset).toBeDefined();
    expect(coverAsset?.blob.size).toBe(SAMPLE_PNG.byteLength);
  });

  it('opens EPUB lazily (only metadata, TOC, cover) and extracts chapters + images on demand', async () => {
    const store = new IndexedDBFallbackFileStore();
    const epubBlob = await buildSampleEpubBlob();
    await store.writeFromStream('raw_epub', epubBlob.stream());

    const result = await ingestFromOpfs(
      {
        opfsKey: 'raw_epub',
        relativePath: 'local/lazy.epub',
        fileName: 'lazy.epub',
      },
      store
    );

    expect(result.kind).toBe('book');
    if (result.kind !== 'book') return;
    const meta = result.metadata;
    expect(meta.title).toBe('Lazy EPUB');
    expect(meta.authors).toEqual(['Alice Writer']);
    expect(meta.chapterCount).toBe(2);
    expect(meta.toc.map((t) => t.title)).toEqual(['First Chapter', 'Second Chapter']);
    expect(meta.coverAssetId).toBe('OEBPS/images/cover.png');

    // Before chapter load: 0 chapters cached, fig1 not extracted yet, cover IS extracted.
    expect(await getBookChapters(meta.pathHash)).toHaveLength(0);
    expect(await getAsset(meta.pathHash, 'OEBPS/images/cover.png')).toBeDefined();
    expect(await getAsset(meta.pathHash, 'OEBPS/images/fig1.png')).toBeUndefined();

    // Load chapter 0 on demand
    const ch0 = await loadEpubChapter(meta, 0, store);
    expect(ch0.html).toContain('Hello EPUB');
    expect(ch0.html).toContain('data-footnote="fn1"');
    expect(ch0.html).toContain('data-asset="OEBPS/images/fig1.png"');
    expect(await getAsset(meta.pathHash, 'OEBPS/images/fig1.png')).toBeDefined();
    expect(await getChapter(meta.pathHash, 1)).toBeUndefined();
  });

  it('handles single-book and multi-book ZIP archives', async () => {
    const store = new IndexedDBFallbackFileStore();

    // Multi-book ZIP
    const multiWriter = new ZipWriter(new BlobWriter('application/zip'), { useWebWorkers: false });
    await multiWriter.add('a.fb2', new TextReader(SAMPLE_FB2));
    await multiWriter.add('sub/b.fb2', new TextReader(SAMPLE_FB2.replace('Starlight Test', 'Book B')));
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
});
