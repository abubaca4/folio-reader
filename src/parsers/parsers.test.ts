import fs from 'node:fs';
import path from 'node:path';
import 'fake-indexeddb/auto';
import { persistedOutput } from './tests/output';
import { BlobReader, BlobWriter, TextReader, Uint8ArrayReader, ZipWriter } from '@zip.js/zip.js';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  getAsset,
  getBookChapters,
  getBookFootnotes,
  getBookMetadata,
  getBookState,
  getChapter,
  getPersistedProgressIndex,
  IndexedDBFallbackFileStore,
  putBookMetadata,
  putBookState,
  resetFolioDBForTests,
} from '@/storage/db';
import { upsertLocalProgressIndexForBook } from '@/sync';
import { getPlatform } from '@/platform';
import type { ReadingAnchor, TocItem } from '@/types/book';
import { normalizeBookLanguage } from '@/utils/bookLanguage';
import { computePathHash, normalizeRelativePath } from '@/utils/pathHash';
import { loadEpubChapter } from './epub/chapter';
import { ingestFromOpfs } from './import/ingest';
import { ensureLatestParserVersion } from './refresh/cachedBook';
import { parserVersion } from './core/parserVersion';
import { TolerantXmlStreamParser } from './tolerantXmlStream';
import { decodeZipFilename } from './archive/zipArchive';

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
      <section id="n1-detail"><p>Nested detail.</p></section>
    </section>
  </body>
  <binary id="cover.png" content-type="image/png">${encodeBase64(SAMPLE_PNG)}</binary>
</FictionBook>`;

async function buildSampleEpubBlob(): Promise<Blob> {
  const writer = new ZipWriter(new BlobWriter('application/epub+zip'), { useWebWorkers: false });
  await writer.add('mimetype', new TextReader('application/epub+zip'));
  await writer.add(
    'META-INF/CONTAINER.XML',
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
        <li><a href="TEXT/%63h1.xhtml#start">First Chapter</a></li>
        <li><a href="text/ch2.xhtml">Second Chapter</a></li>
      </ol>
    </nav>
  </body>
</html>`)
  );
  await writer.add(
    'OEBPS/text/%63h1.xhtml',
    new TextReader(`<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">
  <body>
    <h1 id="start">First Chapter</h1>
    <p>Hello EPUB<a epub:type="noteref" href="#fn1">[1]</a>!</p>
    <img src="../images/fig1.png" alt="Figure 1"/>
    <img src="../images/missing%.png" alt="Missing"/>
    <img src="https://example.invalid/cover.png" alt="External"/>
    <aside epub:type="footnote" id="fn1"><p>EPUB note body</p></aside>
  </body>
</html>`)
  );
  await writer.add(
    'OEBPS/TEXT/CH2.XHTML',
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
    expect(await persistedOutput(meta)).toMatchInlineSnapshot(`
      {
        "blocks": [
          5,
          3,
          2,
        ],
        "chapterCount": 3,
        "chapterIds": [
          "front-matter",
          "ch-1",
          "ch-2",
        ],
        "chapterWeights": [
          54,
          66,
          31,
        ],
        "format": "fb2",
        "navigation": [
          [
            "toc-0",
            0,
          ],
          [
            "toc-3",
            1,
          ],
        ],
        "totalChars": 151,
      }
    `);
    expect(meta.authors).toEqual(['Jane Doe']);
    expect(meta.series).toBe('Chronicles');
    expect(meta.seriesNumber).toBe('1');
    expect(meta.year).toBe('2025');
    expect(meta.coverAssetId).toBe('cover.png');
    expect(meta.chapterCount).toBe(3);
    expect(meta.toc.length).toBe(2);
    expect(meta.toc[0]?.title).toBe('Starlight Test');
    expect(meta.toc[0]?.chapterIndex).toBe(0);
    expect(meta.toc[1]?.title).toBe('Part I');
    expect(meta.toc[1]?.children.map((c) => c.title)).toEqual(['Chapter One', 'Chapter Two']);
    expect(meta.toc[1]?.children.map((c) => c.chapterIndex)).toEqual([1, 2]);

    const chapters = await getBookChapters(meta.pathHash);
    expect(chapters).toHaveLength(3);
    expect(chapters[0]?.chapterId).toBe('front-matter');
    expect(chapters[0]?.html).toContain('fb2-front-cover');
    expect(chapters[0]?.html).toContain('fb2-front-annotation');
    expect(chapters[0]?.html).toContain('Chronicles • 1');
    expect(chapters[1]?.html).toContain('data-footnote="n1"');
    expect(chapters[1]?.html).toContain('&lt;script&gt;safe&lt;/script&gt;');
    expect(chapters[1]?.html).not.toContain('<script>');

    const footnotes = await getBookFootnotes(meta.pathHash);
    expect(footnotes).toHaveLength(1);
    expect(footnotes[0]).toMatchObject({ noteId: 'n1', title: '1' });
    expect(footnotes[0]!.html).toContain('<p>Footnote explanation here.</p>');
    expect(footnotes[0]!.html).toContain('<p>Nested detail.</p>');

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
    expect(await persistedOutput(meta)).toMatchInlineSnapshot(`
      {
        "blocks": [],
        "chapterCount": 2,
        "chapterIds": [
          "OEBPS/text/ch1.xhtml",
          "OEBPS/text/ch2.xhtml",
        ],
        "chapterWeights": [
          400,
          400,
        ],
        "format": "epub",
        "navigation": [
          [
            "epub-toc-0",
            0,
          ],
          [
            "epub-toc-1",
            1,
          ],
        ],
        "totalChars": 800,
      }
    `);
    expect(meta.authors).toEqual(['Alice Writer']);
    expect(meta.chapterCount).toBe(2);
    expect(meta.toc.map((t) => t.title)).toEqual(['First Chapter', 'Second Chapter']);
    expect(meta.toc[0]?.anchorId).toBe('start');
    expect(meta.coverAssetId).toBe('OEBPS/images/cover.png');

    // Before chapter load: 0 chapters cached, fig1 not extracted yet, cover IS extracted.
    expect(await getBookChapters(meta.pathHash)).toHaveLength(0);
    expect(await getAsset(meta.pathHash, 'OEBPS/images/cover.png')).toBeDefined();
    expect(await getAsset(meta.pathHash, 'OEBPS/images/fig1.png')).toBeUndefined();

    // Load chapter 0 on demand
    const ch0 = await loadEpubChapter(meta, 0, store);
    expect(ch0.html).toContain('Hello EPUB');
    expect(ch0.html).toContain('id="start"');
    expect(ch0.html).not.toContain('example.invalid');
    expect(await getAsset(meta.pathHash, 'OEBPS/images/missing%.png')).toBeUndefined();
    expect(ch0.html).toContain('data-footnote="fn1"');
    expect(ch0.html).toContain('data-asset="OEBPS/images/fig1.png"');
    expect(await getAsset(meta.pathHash, 'OEBPS/images/fig1.png')).toBeDefined();
    expect(await getChapter(meta.pathHash, 1)).toBeUndefined();
    expect((await loadEpubChapter(meta, 1, store)).html).toContain('Second chapter text.');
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

  it('recovers from malformed FB2 tags (orphan closing tags, unclosed inline tags, stray &/<, control chars)', async () => {
    const malformedFb2 = `<?xml version="1.0" encoding="utf-8"?>
<FictionBook xmlns="http://www.gribuser.ru/xml/fictionbook/2.0">
  <description>
    <title-info>
      <author><first-name>Test</first-name><last-name>Author</last-name></author>
      <book-title>Malformed Recovery &amp; Resilience</book-title>
      <lang>ru</lang>
    </title-info>
  </description>
  <body>
    <section id="s1">
      <title><p>Глава 1</p></title>
      <p><emphasis><emphasis>Незакрытый тег</emphasis></p>
      <p>На ней лежал маленький мешочек с серебристой пылью.</emphasis></p>
      <p><strong><emphasis>...1977 год...</emphasis></strong></p>
      <p>Проверка: x < 5 & R&D \x07 текст после.</p>
    </section>
    <section id="s2">
      <title><p>Глава 2</p></title>
      <p>Финальный текст после ошибки должен сохраниться полностью.</p>
    </section>
  </body>
</FictionBook>`;

    const store = new IndexedDBFallbackFileStore();
    await store.writeBytes('raw_malformed_fb2', new TextEncoder().encode(malformedFb2));

    const result = await ingestFromOpfs(
      {
        opfsKey: 'raw_malformed_fb2',
        relativePath: 'local/malformed.fb2',
        fileName: 'malformed.fb2',
      },
      store
    );

    expect(result.kind).toBe('book');
    if (result.kind !== 'book') return;
    expect(result.metadata.chapterCount).toBe(2);

    const chapters = await getBookChapters(result.metadata.pathHash);
    expect(chapters).toHaveLength(2);
    expect(chapters[0]?.html).toContain('серебристой пылью');
    expect(chapters[0]?.html).toContain('...1977 год...');
    expect(chapters[0]?.html).toContain('x &lt; 5 &amp; R&amp;D');
    expect(chapters[0]?.html).not.toContain('\x07');
    expect(chapters[1]?.title).toBe('Глава 2');
    expect(chapters[1]?.html).toContain('Финальный текст после ошибки');
  });

  it('parses 100% of real test-books/-cherie-_dni_maroderov_46765.zip beyond "серебристой пылью" to the end', async () => {
    const zipPath = path.resolve(process.cwd(), 'test-books/-cherie-_dni_maroderov_46765.zip');
    if (!fs.existsSync(zipPath)) return;

    const bytes = fs.readFileSync(zipPath);
    const store = new IndexedDBFallbackFileStore();
    await store.writeBytes('raw_maroderov_zip', new Uint8Array(bytes));

    const result = await ingestFromOpfs(
      {
        opfsKey: 'raw_maroderov_zip',
        relativePath: 'local/-cherie-_dni_maroderov_46765.zip',
        fileName: '-cherie-_dni_maroderov_46765.zip',
      },
      store
    );

    expect(result.kind).toBe('book');
    if (result.kind !== 'book') return;

    expect(result.metadata.chapterCount).toBe(105);
    expect(result.metadata.totalChars).toBeGreaterThan(4_500_000);
    expect(result.metadata.parserVersion).toBe(parserVersion('fb2'));
    expect(result.metadata.toc).toHaveLength(105);
    expect(result.metadata.toc[0]?.chapterIndex).toBe(0);
    expect(result.metadata.toc[1]?.title).toBe('Анотация');
    expect(result.metadata.toc[30]?.title).toBe('I Hate Everything About You');
    expect(result.metadata.toc[30]?.chapterIndex).toBe(30);
    expect(result.metadata.toc[104]?.title).toBe('КОНЕЦ');
    expect(result.metadata.toc[104]?.chapterIndex).toBe(104);

    const allChapters = await getBookChapters(result.metadata.pathHash);
    expect(allChapters).toHaveLength(105);

    const ch30 = allChapters[30];
    expect(ch30?.title).toBe('I Hate Everything About You');
    expect(ch30?.html).toContain('серебристой пылью');
    expect(ch30?.html).toContain('...1977 год...');

    const ch31 = allChapters[31];
    expect(ch31?.title).toBe('Отметины и Метки');
    expect(ch31?.charCount).toBeGreaterThan(1000);

    const ch103 = allChapters[103];
    expect(ch103?.title).toBe('Эпилог');
    expect(ch103?.charCount).toBeGreaterThan(1000);

    const ch104 = allChapters[104];
    expect(ch104?.title).toBe('КОНЕЦ');
    expect(ch104?.html).toContain('fanfics.me/fic46765');
  });

  it('streams TolerantXmlStreamParser cleanly across tiny arbitrary chunk boundaries', () => {
    const sample =
      '<?xml version="1.0"?><FictionBook><!-- skipped comment --><body><section><title><p>Ch &amp; 1</p></title><p>Before <!-- mid --> <![CDATA[a < b & c]]> after</emphasis></p></section></body></FictionBook>';
    const events: string[] = [];
    const parser = new TolerantXmlStreamParser({
      onOpenTag: (name) => {
        events.push(`+${name.toLowerCase()}`);
      },
      onText: (txt) => events.push(`#${txt}`),
      onCloseTag: (name) => {
        events.push(`-${name.toLowerCase()}`);
      },
    });
    for (let i = 0; i < sample.length; i += 5) {
      parser.write(sample.slice(i, i + 5));
    }
    parser.close();

    expect(events).toContain('+section');
    expect(events).toContain('-section');
    expect(events).toContain('-body');
    const allText = events
      .filter((e) => e.startsWith('#'))
      .map((e) => e.slice(1))
      .join('');
    expect(allText).toContain('Ch & 1');
    expect(allText).toContain('Before  a < b & c after');
  });

  it('extracts FB2 TOC accurately when <body> has top-level <title>/<epigraph>, missing section ids, nested sections, and <poem><title>', async () => {
    const fb2 = `<?xml version="1.0" encoding="utf-8"?>
<FictionBook xmlns="http://www.gribuser.ru/xml/fictionbook/2.0">
  <description>
    <title-info>
      <author><first-name>Test</first-name><last-name>Author</last-name></author>
      <book-title>Body Intro &amp; Poem Title</book-title>
      <lang>ru</lang>
    </title-info>
  </description>
  <body>
    <title><p>Test Author</p><p>Body Intro &amp; Poem Title</p></title>
    <section>
      <title><p>Глава 1</p><p>Начало</p></title>
      <p>Первый абзац главы.</p>
      <poem>
        <title><p>Баллада внутри главы</p></title>
        <stanza><v>Строка первая</v></stanza>
      </poem>
    </section>
    <section>
      <title><p>Часть II</p></title>
      <section>
        <title><p>Глава 2</p></title>
        <p>Вторая глава.</p>
      </section>
    </section>
  </body>
</FictionBook>`;

    const store = new IndexedDBFallbackFileStore();
    await store.writeBytes('raw_body_title_fb2', new TextEncoder().encode(fb2));

    const result = await ingestFromOpfs(
      {
        opfsKey: 'raw_body_title_fb2',
        relativePath: 'local/body-title.fb2',
        fileName: 'body-title.fb2',
      },
      store
    );

    expect(result.kind).toBe('book');
    if (result.kind !== 'book') return;

    const meta = result.metadata;
    expect(meta.parserVersion).toBe(parserVersion('fb2'));
    expect(meta.chapterCount).toBe(2);
    expect(meta.toc.map((item) => item.title)).toEqual(['Глава 1 Начало', 'Часть II']);
    expect(meta.toc[0]?.chapterIndex).toBe(0);
    expect(meta.toc[1]?.chapterIndex).toBe(1);
    expect(meta.toc[1]?.children.map((c) => c.title)).toEqual(['Глава 2']);
    expect(meta.toc[1]?.children[0]?.chapterIndex).toBe(1);

    const ch0 = await getChapter(meta.pathHash, 0);
    expect(ch0?.title).toBe('Глава 1 Начало');
    expect(ch0?.html).toContain('Баллада внутри главы');
  });

  it('extracts valid non-empty TOC for real FB2 files in test-books/ (Amber and LOTR)', async () => {
    const amberPath = path.resolve(process.cwd(), 'test-books/01_Devyat_printsev_Ambera.fb2');
    if (fs.existsSync(amberPath)) {
      const store = new IndexedDBFallbackFileStore();
      await store.writeBytes('raw_amber', new Uint8Array(fs.readFileSync(amberPath)));
      const res = await ingestFromOpfs(
        {
          opfsKey: 'raw_amber',
          relativePath: 'test-books/01_Devyat_printsev_Ambera.fb2',
          fileName: '01_Devyat_printsev_Ambera.fb2',
        },
        store
      );
      expect(res.kind).toBe('book');
      if (res.kind === 'book') {
        expect(res.metadata.chapterCount).toBe(14);
        expect(res.metadata.toc).toHaveLength(14);
        expect(res.metadata.toc[0]?.chapterIndex).toBe(0);
        expect(res.metadata.toc[1]).toMatchObject({ title: 'Глава 1', chapterIndex: 1 });
        expect(res.metadata.toc[13]).toMatchObject({ title: 'Глава 13', chapterIndex: 13 });
      }
    }

    const lotrPath = path.resolve(process.cwd(), 'test-books/Властелин колец(1-3).fb2');
    if (fs.existsSync(lotrPath)) {
      const store = new IndexedDBFallbackFileStore();
      await store.writeBytes('raw_lotr', new Uint8Array(fs.readFileSync(lotrPath)));
      const res = await ingestFromOpfs(
        {
          opfsKey: 'raw_lotr',
          relativePath: 'test-books/Властелин колец(1-3).fb2',
          fileName: 'Властелин колец(1-3).fb2',
        },
        store
      );
      expect(res.kind).toBe('book');
      if (res.kind === 'book') {
        const meta = res.metadata;
        expect(meta.toc.length).toBeGreaterThanOrEqual(8);
        expect(meta.toc[0]?.chapterIndex).toBe(0);
        expect(meta.toc[1]?.title).toBe('ВЛАСТЕЛИН КОЛЕЦ');
        expect(meta.toc[1]?.chapterIndex).toBe(1);

        const guardians = meta.toc.find((t) => t.title === 'ХРАНИТЕЛИ');
        expect(guardians).toBeDefined();
        expect(guardians?.children.map((c) => c.title)).toEqual(['КНИГА I', 'КНИГА II']);
        expect(guardians?.children[0]?.children.length).toBe(12);
        expect(guardians?.children[0]?.children[0]?.title).toBe('Глава I ДОЛГОЖДАННОЕ УГОЩЕНИЕ');

        const flatten = (items: TocItem[]): TocItem[] =>
          items.flatMap((it) => [it, ...flatten(it.children)]);
        const flatToc = flatten(meta.toc);
        for (const item of flatToc) {
          expect(item.chapterIndex).toBeGreaterThanOrEqual(0);
          expect(item.chapterIndex).toBeLessThan(meta.chapterCount);
        }
      }
    }
  });

  it('auto re-parses stale parserVersion books when raw file exists in OPFS and preserves ReadingAnchor', async () => {
    const fb2 = `<?xml version="1.0" encoding="utf-8"?>
<FictionBook xmlns="http://www.gribuser.ru/xml/fictionbook/2.0">
  <description>
    <title-info>
      <book-title>Upgrade Test</book-title>
      <lang>en</lang>
    </title-info>
  </description>
  <body>
    <title><p>Upgrade Test</p></title>
    <section><title><p>One</p></title><p>Alpha text</p></section>
    <section><title><p>Two</p></title><p>Target sentence here</p></section>
  </body>
</FictionBook>`;

    const platform = getPlatform();
    const opfsKey = 'raw_upgrade_test.fb2';
    await platform.fileStore.writeBytes(opfsKey, new TextEncoder().encode(fb2));

    const initial = await ingestFromOpfs(
      {
        opfsKey,
        relativePath: 'local/upgrade-test.fb2',
        fileName: 'upgrade-test.fb2',
      },
      platform.fileStore
    );
    expect(initial.kind).toBe('book');
    if (initial.kind !== 'book') return;

    const anchor: ReadingAnchor = {
      chapterId: 'sec-1',
      chapterIndex: 1,
      blockIndex: 1,
      charOffset: 7,
      contextBefore: 'Target ',
      contextAfter: 'sentence here',
      globalPercent: 60,
      updatedAt: 123456789,
    };
    await putBookState({
      pathHash: initial.metadata.pathHash,
      updatedAt: 123456789,
      percent: 60,
      anchor,
      bookmarks: [{ id: 'bm-1', label: 'Two', anchor, createdAt: 123456789 }],
    });

    // Simulate legacy cached entry from an older parser version with empty TOC and pinned state.
    const staleMeta = {
      ...initial.metadata,
      parserVersion: undefined,
      isPinned: true,
      toc: [],
    };
    await putBookMetadata(staleMeta);

    const upgraded = await ensureLatestParserVersion(staleMeta);
    expect(upgraded.parserVersion).toBe(parserVersion('fb2'));
    expect(upgraded.isPinned).toBe(true);
    expect(upgraded.toc.map((t) => t.title)).toEqual(['One', 'Two']);

    const savedState = await getBookState(upgraded.pathHash);
    expect(savedState?.anchor).toEqual(anchor);
    expect(savedState?.bookmarks).toHaveLength(1);

    // If raw file is missing from OPFS, returns cached metadata gracefully without throwing.
    const missingRawMeta = { ...upgraded, parserVersion: 0, opfsKey: 'missing_opfs_key' };
    expect(await ensureLatestParserVersion(missingRawMeta)).toEqual(upgraded);
    await putBookMetadata(missingRawMeta);
    const untouched = await ensureLatestParserVersion(missingRawMeta);
    expect(untouched.parserVersion).toBe(0);
  });

  it('renders <empty-line/> without <hr>, styles FB2 semantic tags, normalizes book language, and builds Front Matter for Zykov FB2', async () => {
    expect(normalizeBookLanguage('rus')).toBe('ru');
    expect(normalizeBookLanguage('ru-RU')).toBe('ru');
    expect(normalizeBookLanguage('Russian')).toBe('ru');
    expect(normalizeBookLanguage('en-US')).toBe('en');
    expect(normalizeBookLanguage(undefined)).toBe('ru');

    const fb2 = `<?xml version="1.0" encoding="utf-8"?>
<FictionBook xmlns="http://www.gribuser.ru/xml/fictionbook/2.0" xmlns:l="http://www.w3.org/1999/xlink">
  <description>
    <title-info>
      <author><first-name>Виталий</first-name><last-name>Зыков</last-name></author>
      <book-title>Тестовая книга</book-title>
      <annotation><p>Краткая аннотация.</p></annotation>
      <coverpage><image l:href="#cov.png"/></coverpage>
      <lang>rus</lang>
      <sequence name="Дорога домой" number="10"/>
    </title-info>
  </description>
  <body>
    <section>
      <title><p>Прологус</p></title>
      <epigraph><p>Цитата эпиграфа.</p><text-author>Автор цитаты</text-author></epigraph>
      <empty-line/>
      <subtitle>* * *</subtitle>
      <p>Основной абзац.</p>
    </section>
  </body>
  <binary id="cov.png" content-type="image/png">${encodeBase64(SAMPLE_PNG)}</binary>
</FictionBook>`;

    const store = new IndexedDBFallbackFileStore();
    await store.writeBytes('raw_semantic_fb2', new TextEncoder().encode(fb2));
    const res = await ingestFromOpfs(
      {
        opfsKey: 'raw_semantic_fb2',
        relativePath: 'local/semantic.fb2',
        fileName: 'semantic.fb2',
      },
      store
    );
    expect(res.kind).toBe('book');
    if (res.kind !== 'book') return;

    expect(res.metadata.language).toBe('ru');
    expect(res.metadata.chapterCount).toBe(2);

    const ch0 = await getChapter(res.metadata.pathHash, 0);
    expect(ch0?.chapterId).toBe('front-matter');
    expect(ch0?.html).toContain('fb2-front-cover');
    expect(ch0?.html).toContain('fb2-front-title');
    expect(ch0?.html).toContain('fb2-front-annotation');
    expect(ch0?.html).toContain('Дорога домой • 10');

    const ch1 = await getChapter(res.metadata.pathHash, 1);
    expect(ch1?.html).toContain('<div class="fb2-empty-line"');
    expect(ch1?.html).not.toContain('<hr');
    expect(ch1?.html).toContain('<blockquote class="fb2-epigraph"');
    expect(ch1?.html).toContain('<p class="fb2-text-author"');
    expect(ch1?.html).toContain('<h3 class="fb2-subtitle"');

    // Also verify real Zykov test book if present in test-books/
    const zykovPath = path.resolve(
      process.cwd(),
      'test-books/10_Великие_Спящие_Эпилог_2_Безымянный_раб_10.fb2.zip'
    );
    if (fs.existsSync(zykovPath)) {
      await store.writeBytes('raw_zykov_zip', new Uint8Array(fs.readFileSync(zykovPath)));
      const zRes = await ingestFromOpfs(
        {
          opfsKey: 'raw_zykov_zip',
          relativePath: 'test-books/10_Великие_Спящие_Эпилог_2_Безымянный_раб_10.fb2.zip',
          fileName: '10_Великие_Спящие_Эпилог_2_Безымянный_раб_10.fb2.zip',
        },
        store
      );
      expect(zRes.kind).toBe('book');
      if (zRes.kind === 'book') {
        expect(zRes.metadata.language).toBe('ru');
        const zFront = await getChapter(zRes.metadata.pathHash, 0);
        expect(zFront?.chapterId).toBe('front-matter');
        expect(zFront?.html).toContain('fb2-front-cover');
        expect(zFront?.html).toContain('Дорога домой • 10');
        const zCh1 = await getChapter(zRes.metadata.pathHash, 1);
        expect(zCh1?.title).toBe('Прологус');
        expect(zCh1?.html).not.toContain('<hr');
      }
    }
  });

  it('parses multiple FB2 <author> elements AND repeated <first-name> blocks inside a single <author> without concatenating fields', async () => {
    const store = new IndexedDBFallbackFileStore();

    // Case 1: Standard separate <author> elements
    const multiStandard = `<?xml version="1.0" encoding="utf-8"?>
<FictionBook xmlns="http://www.gribuser.ru/xml/fictionbook/2.0">
  <description>
    <title-info>
      <author><first-name>Павел</first-name><middle-name>Николаевич</middle-name><last-name>Асс</last-name></author>
      <author><first-name>Нестор</first-name><middle-name>Онуфриевич</middle-name><last-name>Бегемотов</last-name></author>
      <book-title>Штирлиц или как размножаются ежики</book-title>
    </title-info>
  </description>
  <body><section><title><p>Предисловие</p></title><p>Текст.</p></section></body>
</FictionBook>`;

    await store.writeBytes('raw_multi_std', new TextEncoder().encode(multiStandard));
    const stdRes = await ingestFromOpfs(
      { opfsKey: 'raw_multi_std', relativePath: 'local/multi_std.fb2', fileName: 'multi_std.fb2' },
      store
    );
    expect(stdRes.kind).toBe('book');
    if (stdRes.kind === 'book') {
      expect(stdRes.metadata.authors).toEqual([
        'Павел Николаевич Асс',
        'Нестор Онуфриевич Бегемотов',
      ]);
    }

    // Case 2: Multiple authors packed inside a single <author> tag (real-world malformed FB2)
    const realShtirlitzPath = path.resolve(
      process.cwd(),
      'test-books/Асс Павел. Штирлиц или как размножаются ежики.fb2'
    );
    if (fs.existsSync(realShtirlitzPath)) {
      await store.writeBytes('raw_shtirlitz', new Uint8Array(fs.readFileSync(realShtirlitzPath)));
      const realRes = await ingestFromOpfs(
        {
          opfsKey: 'raw_shtirlitz',
          relativePath: 'local/shtirlitz.fb2',
          fileName: 'shtirlitz.fb2',
        },
        store
      );
      expect(realRes.kind).toBe('book');
      if (realRes.kind === 'book') {
        expect(realRes.metadata.authors).toEqual([
          'Павел Николаевич Асс',
          'Нестор Онуфриевич Бегемотов',
        ]);
      }
    }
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
});
