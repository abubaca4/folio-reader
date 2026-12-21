import 'fake-indexeddb/auto';
import { beforeEach, expect, it } from 'vitest';
import {
  getAsset,
  getBookChapters,
  getBookFootnotes,
  getChapter,
  IndexedDBFallbackFileStore,
} from '@/storage/db';
import { normalizeBookLanguage } from '@/utils/bookLanguage';
import { parserVersion } from '../core/parserVersion';
import { ingestFromOpfs } from '../import/ingest';
import { resetTestDatabase } from '@/storage/tests/database';
import { persistedOutput } from '../tests/output';
import { encodeBase64, SAMPLE_FB2 } from '../tests/sampleFb2';
import { SAMPLE_PNG } from '../tests/sampleImage';

beforeEach(resetTestDatabase);

it('keeps damaged front cover and inline images in their reading positions', async () => {
  const xml =
    '<FictionBook><description><title-info><book-title>Images</book-title>' +
    '<coverpage><image href="#cover"/></coverpage></title-info></description>' +
    '<body><section><p>Before</p><image href="#inline"/><p>After</p></section></body>' +
    '<binary id="cover" content-type="image/png">???</binary>' +
    '<binary id="inline" content-type="image/png">YQ===!Yg==</binary></FictionBook>';
  const store = new IndexedDBFallbackFileStore();
  await store.writeBytes('broken_images', new TextEncoder().encode(xml));
  const result = await ingestFromOpfs(
    { opfsKey: 'broken_images', relativePath: 'local/images.fb2', fileName: 'images.fb2' },
    store
  );

  expect(result.kind).toBe('book');
  if (result.kind !== 'book') return;
  const { pathHash, coverAssetId } = result.metadata;
  expect(coverAssetId).toBe('cover');
  const [front, body] = await getBookChapters(pathHash);
  expect(front?.html).toContain('data-asset="cover"');
  expect(body?.html).toMatch(/Before.*data-asset="inline".*After/s);
  expect((await getAsset(pathHash, 'cover'))?.blob.size).toBe(0);
  expect(await (await getAsset(pathHash, 'inline'))?.blob.text()).toBe('ab');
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

it('normalizes book language codes and names', () => {
  expect(normalizeBookLanguage('rus')).toBe('ru');
  expect(normalizeBookLanguage('ru-RU')).toBe('ru');
  expect(normalizeBookLanguage('Russian')).toBe('ru');
  expect(normalizeBookLanguage('en-US')).toBe('en');
  expect(normalizeBookLanguage(undefined)).toBe('ru');
});

it('renders FB2 semantic tags and builds front matter', async () => {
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
});

it('parses multiple FB2 author elements without concatenating fields', async () => {
  const store = new IndexedDBFallbackFileStore();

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
});
