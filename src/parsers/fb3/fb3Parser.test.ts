// @vitest-environment node
import 'fake-indexeddb/auto';
import { BlobWriter, TextReader, Uint8ArrayReader, ZipWriter } from '@zip.js/zip.js';
import { beforeEach, expect, it, vi } from 'vitest';
import { setPlatformFileStore } from '@/platform';
import {
  clearFolioDBDataForTests,
  getAsset,
  getBookChapters,
  getBookMetadata,
  getFootnote,
  IndexedDBFallbackFileStore,
  putBookMetadata,
  putChaptersBatch,
} from '@/storage/db';
import { stageBookReplacement } from '@/sync/bookReplacement';
import { persistedOutput } from '../tests/output';
import { SAMPLE_PNG } from '../tests/sampleImage';
import { Fb3Parser } from './fb3Parser';
import { FB3_BODY_NS } from './xml';

vi.mock('@/storage/db', { spy: true });

const fileName = 'Generated.fb3';
const pathHash = 'fb3-generated';
const store = new IndexedDBFallbackFileStore();
const rels = '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">';
const imageType = 'http://www.fictionbook.org/FictionBook3/relationships/image';
const bodyOpen = `<b:fb3-body xmlns:b="${FB3_BODY_NS}" xmlns:x="http://www.w3.org/1999/xlink" xmlns:f="urn:foreign">`;

beforeEach(async () => {
  await clearFolioDBDataForTests();
  setPlatformFileStore(store);
  vi.clearAllMocks();
});

async function fb3(xml: string, extra: Record<string, string | Uint8Array> = {}) {
  const zip = new ZipWriter(new BlobWriter(), { useWebWorkers: false });
  for (const [path, content] of Object.entries({
    'fb3/description.xml':
      '<fb3-description xmlns="http://www.fictionbook.org/FictionBook3/description"><title><main>Example</main></title></fb3-description>',
    'fb3/body.xml': xml,
    ...extra,
  })) {
    await zip.add(
      path,
      typeof content === 'string' ? new TextReader(content) : new Uint8ArrayReader(content)
    );
  }
  return zip.close();
}

function context(blob: Blob) {
  return { blob, pathHash, relativePath: fileName, fileName, fileSize: blob.size };
}

it('imports nested FB3 sections, anchors, formatted text, notes and embedded illustrations', async () => {
  const blob = await fb3(
    `${bodyOpen}
    <b:title><b:p><b:img src="first" alt="&#34;photo&#34;"/></b:p><b:p>Book heading</b:p></b:title>
    <b:section id="part"><b:title><b:p>Part <b:em>one</b:em></b:p></b:title>
      <b:section id="chapter"><b:title><b:p>Chapter</b:p></b:title>
        <b:p id="start"><b:strong>Bold</b:strong> &amp; <b:underline>underlined</b:underline>.
          <b:a x:href="#end">Go</b:a><b:a x:href="https://example.test/">External</b:a>
          <b:a x:href="javascript:alert(1)">Unsafe link</b:a>
          Literal data-fb3-target="0" remains. <b:note href="n1"/></b:p>
        <b:ol><b:li>One</b:li><b:ul><b:li>Nested</b:li></b:ul><b:li>Two</b:li></b:ol>
        <b:table><b:title><b:p>Caption</b:p></b:title><b:tr><b:th colspan="2"><b:p>Head</b:p></b:th><b:td rowspan="-1"><b:p>Cell</b:p></b:td></b:tr></b:table>
        <b:pre><b:p>  code</b:p><b:p>second line</b:p></b:pre>
        <b:p><b:img src="alias"/><b:img src="external" alt="&lt;External image&gt;"/>
          <b:img src="broken" alt="Broken image"/><b:img src="unsafe" alt="Unavailable"/></b:p>
        <f:script>Secret script contents</f:script>
      </b:section>
      <b:section id="last"><b:p id="end">End. <b:a x:href="#start">Back</b:a></b:p></b:section>
    </b:section>
    <b:section><b:br/><b:p> </b:p></b:section>
    <b:notes><b:notebody id="n1"><b:p>Note <b:em>text</b:em>.</b:p></b:notebody></b:notes>
  </b:fb3-body>`,
    {
      'fb3/_rels/body.xml.rels': `${rels}
      <Relationship Id="first" Type="${imageType}" Target="images/photo.png"/>
      <Relationship Id="alias" Type="${imageType}" Target="images/photo.png"/>
      <Relationship Id="external" Type="${imageType}" Target="https://example.test/cover.png" TargetMode="External"/>
      <Relationship Id="unsafe" Type="${imageType}" Target="https://user@example.test/photo.png" TargetMode="External"/>
      <Relationship Id="broken" Type="${imageType}" Target="images/invalid.png"/>
      </Relationships>`,
      'fb3/images/photo.png': SAMPLE_PNG,
      'fb3/images/invalid.png': 'not PNG',
    }
  );
  const book = await new Fb3Parser().ingest(context(blob));
  await persistedOutput(book);
  expect(book.format).toBe('fb3');
  expect(book.chapterCount).toBe(4);
  expect(book.toc).toMatchObject([
    { title: 'Book heading', chapterIndex: 0 },
    {
      title: 'Part one',
      chapterIndex: 1,
      children: [{ title: 'Chapter', chapterIndex: 2 }, { chapterIndex: 3 }],
    },
  ]);
  const [intro, part, chapter, last] = await getBookChapters(pathHash);
  expect(intro!.html).toContain('<img data-asset="fb3-image-0" alt="&quot;photo&quot;"');
  expect(part!.html).toContain(`<span id="${book.toc[1]!.anchorId}"></span>`);
  expect(chapter!.html).toContain('<strong>Bold</strong> &amp; <u>underlined</u>');
  expect(chapter!.html).toMatch(/href="#fb3-anchor-\d+" data-fb3-chapter="3">Go<\/a>/);
  expect(last!.html).toMatch(/href="#fb3-anchor-\d+" data-fb3-chapter="2">Back<\/a>/);
  expect(chapter!.html).toContain('target="_blank" rel="noopener noreferrer"');
  expect(chapter!.html).toContain('Literal data-fb3-target=&quot;0&quot; remains.');
  expect(chapter!.html).toContain('<span>Unsafe link</span>');
  expect(chapter!.html).not.toMatch(/javascript:|Secret script contents|rowspan|data-fb3-target="/);
  expect(chapter!.html).toContain('<li>One<ul><li>Nested</li></ul></li><li>Two</li></ol>');
  expect(chapter!.html).toContain('<table><tbody><tr><th colspan="2"><p>Head</p></th>');
  expect(chapter!.html).toContain('<span>  code</span>\n<span>second line</span>');
  expect(chapter!.html).toContain('data-footnote="n1" class="folio-footnote-ref">[1]</a>');
  expect(chapter!.html).toContain('<img data-asset="fb3-image-0"');
  expect(chapter!.html).toContain(
    '<span data-external-image="https://example.test/cover.png">&lt;External image&gt;</span>'
  );
  expect(chapter!.html).toContain('<span>Broken image</span><span>Unavailable</span>');
  expect(chapter!.html).not.toContain('user@example.test');
  expect(book.coverAssetId).toBeUndefined();
  expect((await getAsset(pathHash, 'fb3-image-0'))?.mimeType).toBe('image/png');
  expect(await getAsset(pathHash, 'fb3-image-1')).toBeUndefined();
  expect((await getFootnote(pathHash, 'n1'))?.html).toBe('<p>Note <em>text</em>.</p>');
});

it('bounds eager chapters for a single long section', async () => {
  const blob = await fb3(
    `${bodyOpen}<b:section id="single">${'<b:p>Line</b:p>'.repeat(1200)}</b:section></b:fb3-body>`
  );
  const book = await new Fb3Parser().ingest(context(blob));
  await persistedOutput(book);
  expect(book.chapterCount).toBe(3);
  expect(book.toc).toHaveLength(1);
  expect((await getBookChapters(pathHash)).map(({ blockCount }) => blockCount)).toEqual([
    512, 512, 176,
  ]);
});

it.each([
  ['<fb3-body><section><p>Wrong namespace</p></section></fb3-body>', /Expected an FB3 body/],
  [`<!DOCTYPE fb3-body>${bodyOpen}</b:fb3-body>`, /DOCTYPE is unsupported/],
  [`${bodyOpen}<b:section><b:p> </b:p></b:section></b:fb3-body>`, /no readable content/],
])('rejects invalid FB3 body input', async (xml, error) => {
  const blob = await fb3(xml);
  await expect(new Fb3Parser().ingest(context(blob))).rejects.toThrow(error);
  expect(await getBookMetadata(pathHash)).toBeUndefined();
});

it.each([true, false])(
  'discards a partially written FB3 replacement, cancel=%s',
  async (cancel) => {
    const original = await fb3(
      `${bodyOpen}<b:section><b:p>Original</b:p></b:section></b:fb3-body>`
    );
    const book = await new Fb3Parser().ingest(context(original));
    await putBookMetadata(book);
    const chapters = await getBookChapters(pathHash);
    const text = 'Fresh chapter. '.repeat(300);
    const sections = `<b:section><b:p>${text}</b:p></b:section>`.repeat(24);
    const candidate = await fb3(
      `${bodyOpen}${sections}${cancel ? '</b:fb3-body>' : '</b:invalid>'}`
    );
    const bytes = new Uint8Array(await candidate.arrayBuffer());
    const controller = new AbortController();
    const write = vi.mocked(putChaptersBatch);
    write.mockClear();
    if (cancel) {
      const actual = await vi.importActual<typeof import('@/storage/db')>('@/storage/db');
      write.mockImplementationOnce(async (rows) => {
        await actual.putChaptersBatch(rows);
        controller.abort();
      });
    }
    const replacement = stageBookReplacement({
      book,
      fileStore: store,
      signal: controller.signal,
      write: (key) => store.writeBytes(key, bytes),
    });
    if (cancel) await expect(replacement).rejects.toMatchObject({ name: 'AbortError' });
    else await expect(replacement).rejects.toThrow(/unexpected close tag/);
    const stagePath = write.mock.calls[0]?.[0][0]?.pathHash;
    expect(stagePath).toBeTruthy();
    expect(stagePath).not.toBe(pathHash);
    expect(await getBookChapters(stagePath!)).toEqual([]);
    expect(await getBookMetadata(pathHash)).toEqual(book);
    expect(await getBookChapters(pathHash)).toEqual(chapters);
    expect(await store.listKeys()).toEqual([]);
  }
);
