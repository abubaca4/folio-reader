import 'fake-indexeddb/auto';
import {
  getAsset,
  getBookFootnotes,
  getBookMetadata,
  getChapter,
  putChaptersBatch,
} from '@/storage/db';
import { expect, it, vi } from 'vitest';
import { TolerantXmlStreamParser } from '../tolerantXmlStream';
import { Fb2Parser } from './fb2Parser';

vi.mock('@/storage/db', { spy: true });

function context(blob: Blob, fileName: string) {
  return { blob, fileName, fileSize: blob.size, pathHash: fileName, relativePath: fileName };
}

it('keeps external body and note images inert and prefers a package cover', async () => {
  const fileName = 'external-images.fb2';
  const blob = new Blob([
    '<FictionBook><description><title-info><book-title>Example</book-title><coverpage>',
    '<image href="https://example.test/remote-cover.png"/><image href="#cover.png"/>',
    '</coverpage></title-info></description><body><section>',
    '<image id="first&amp;fig" href="https://example.test/body.png?a=1&amp;b=2" alt="&lt;Fig&gt;"/>',
    '<image href="#cover.png"/><image href="//example.test/unsafe.png" alt="Fallback"/>',
    '</section></body><body name="notes"><section id="n1">',
    '<image href="https://example.test/note.png" alt="A &amp; B"/>',
    '</section></body><binary id="cover.png" content-type="image/png">YWJj</binary></FictionBook>',
  ]);
  const book = await new Fb2Parser().parse(context(blob, fileName));
  expect(book.coverAssetId).toBe('cover.png');
  const cover = await getChapter(fileName, 0);
  expect(cover?.html).toContain('data-asset="cover.png"');
  expect(cover?.html).not.toContain('remote-cover.png');
  expect((await getChapter(fileName, 1))?.html).toBe(
    '<span data-external-image="https://example.test/body.png?a=1&amp;b=2" id="first&amp;fig" data-block="0">&lt;Fig&gt;</span>' +
      '<img data-asset="cover.png" alt="" class="folio-book-image" data-block="1" />' +
      '<span data-block="2">Fallback</span>'
  );
  expect(await getAsset(fileName, 'https://example.test/body.png?a=1&b=2')).toBeUndefined();
  expect(await getBookFootnotes(fileName)).toMatchObject([
    {
      noteId: 'n1',
      html: '<span data-external-image="https://example.test/note.png">A &amp; B</span>',
    },
  ]);
});

it.each([
  ['', '', ''],
  [' alt="&lt;Cover&gt; &amp; trees"', '&lt;Cover&gt; &amp; trees', '<Cover> & trees'],
])('keeps a linked cover and supplied alternative text (%s)', async (alt, escaped, decoded) => {
  const fileName = `external-cover-${decoded.length}.fb2`;
  const url = 'https://example.test/cover.png';
  const blob = new Blob([
    '<FictionBook><description><title-info><book-title>Example</book-title>',
    `<coverpage><image href="${url}"${alt}/></coverpage></title-info></description>`,
    '<body><section><p>Text</p></section></body></FictionBook>',
  ]);
  const book = await new Fb2Parser().parse(context(blob, fileName));
  expect(book.coverAssetId).toBeUndefined();
  expect(await getAsset(fileName, url)).toBeUndefined();
  expect(await getChapter(fileName, 0)).toMatchObject({
    blockCount: 2,
    charCount: 'Example'.length + decoded.length,
    html:
      `<div class="fb2-front-cover" data-block="0"><span data-external-image="${url}">${escaped}</span></div>` +
      '<div class="fb2-front-details"><h1 class="fb2-front-title" data-block="1">Example</h1></div>',
  });
});

it('preserves chapter order, nested titles and top-level block markers', async () => {
  const blob = new Blob([
    '<FictionBook><body><section id="parent"><title><p>Parent <emphasis>title</emphasis></p></title>',
    '<epigraph><p>First</p><text-author>Writer</text-author></epigraph>',
    '<section id="child"><title><p>Child</p><p>title</p></title>',
    '<poem><title>Verse title</title><stanza><v>Verse</v></stanza></poem>',
    '<p>Text <strong>bold</strong></p><empty-line/></section><p>Tail</p>',
    '</section></body></FictionBook>',
  ]);
  const fileName = 'nested.fb2';
  const book = await new Fb2Parser().parse(context(blob, fileName));
  expect(book.chapterIds).toEqual(['parent', 'child', 'parent']);
  expect(book.toc).toMatchObject([
    {
      title: 'Parent title',
      chapterIndex: 0,
      children: [{ title: 'Child title', chapterIndex: 1 }],
    },
  ]);
  expect((await getChapter(fileName, 0))?.html).toBe(
    '<h2 class="fb2-chapter-title" data-block="0">Parent title</h2>' +
      '<blockquote class="fb2-epigraph" data-block="1"><p>First</p>' +
      '<p class="fb2-text-author">Writer</p></blockquote>'
  );
  expect(await getChapter(fileName, 1)).toMatchObject({
    blockCount: 4,
    html:
      '<h2 class="fb2-chapter-title" data-block="0">Child title</h2>' +
      '<div class="fb2-poem" data-block="1"><div class="fb2-poem-title">Verse title</div>' +
      '<div class="fb2-stanza"><p class="fb2-verse">Verse</p></div></div>' +
      '<p data-block="2">Text <strong>bold</strong></p>' +
      '<div class="fb2-empty-line" data-block="3" aria-hidden="true"></div>',
  });
  expect((await getChapter(fileName, 2))?.html).toBe('<p data-block="0">Tail</p>');
  expect(await getBookMetadata(fileName)).toBeUndefined();
});

it('pauses inside a dense input chunk until the current write settles on abort', async () => {
  const source = '<FictionBook><body>' + '<section><p>Text</p></section>'.repeat(100);
  const blob = new Blob([source]);
  const cancel = vi.fn();
  vi.spyOn(blob, 'stream').mockReturnValue(
    new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(source));
      },
      cancel,
    })
  );
  const signal = new AbortController();
  let release!: () => void;
  const batch = new Promise<void>((resolve) => {
    release = resolve;
  });
  const write = vi.mocked(putChaptersBatch).mockClear().mockReturnValue(batch);
  const settled = vi.fn();
  const parsed = new Fb2Parser()
    .parse(context(blob, 'dense.fb2'), signal.signal)
    .then(settled, settled);
  try {
    await vi.waitFor(() => expect(write).toHaveBeenCalledTimes(1));
    expect(write.mock.calls[0]?.[0]).toHaveLength(8);
    signal.abort();
    expect(settled).not.toHaveBeenCalled();
    release();
    await parsed;
    expect(write).toHaveBeenCalledTimes(1);
    expect(settled).toHaveBeenCalledWith(expect.objectContaining({ name: 'AbortError' }));
    expect(cancel).toHaveBeenCalledOnce();
  } finally {
    release();
    write.mockRestore();
  }
});

it('resumes recovered closing tags before reading the rest of the chunk', async () => {
  const closed: string[] = [];
  let release!: () => void;
  const batch = new Promise<void>((resolve) => {
    release = resolve;
  });
  const parser = new TolerantXmlStreamParser({
    onOpenTag() {},
    onText() {},
    onCloseTag(name) {
      closed.push(name);
      if (name === 'section') return batch;
    },
  });
  const parsed = parser.write(
    '<FictionBook><body><section><p>Text</FictionBook><binary>YQ==</binary>'
  );
  expect(closed).toEqual(['p', 'section']);
  release();
  await parsed;
  await parser.close();
  expect(closed).toEqual(['p', 'section', 'body', 'fictionbook', 'binary']);
});

it('preserves distinct notes and resumes main text after omitted note and body closes', async () => {
  const fileName = 'unclosed-notes.fb2';
  const blob = new Blob([
    '<FictionBook><body><section id="start"><p>',
    '<a href="unavailable">Link<a href="#n1" type="note">1</a><a href="#n2">2</a>',
    '<a href="#n3" type="note">3</a><a href="#detail" type="note">Detail</a>',
    '<image href="#inline.png"/><style name="emphasis">Inline</style></p>',
    '<body name="notes"><section id="n1"><title><p>First</p><p>note</p></title>',
    '<p>First text<strong> stays<section id="n2"><title><p>Second note</p></title>',
    '<poem><title><p>Verse title</p></title><stanza><v>Verse</v></stanza></poem>',
    '<p>Second text<section id="n3"><p>Third text</p>',
    '<section id="detail"><p>Nested detail</p></section><p>Trailing note text</p></section>',
    '<body><section id="end"><p>Final text</p></section></body></FictionBook>',
  ]);
  const book = await new Fb2Parser().parse(context(blob, fileName));
  expect(book.chapterIds).toEqual(['start', 'end']);
  const firstChapter = await getChapter(fileName, 0);
  expect(firstChapter?.html).toContain(
    '<a href="#fn-n3" data-footnote="n3" class="folio-footnote-ref">3</a>' +
      '<a href="#fn-detail" data-footnote="detail" class="folio-footnote-ref">Detail</a>' +
      '<img data-asset="inline.png" alt="" class="folio-book-image" />Inline</p>'
  );
  expect(firstChapter?.html).toContain('<span>Link</span><a href="#fn-n1"');
  expect((await getChapter(fileName, 1))?.html).toContain('Final text');
  expect(await getBookFootnotes(fileName)).toMatchObject([
    { noteId: 'n1', title: 'First note', html: '<p>First text<strong> stays</strong></p>' },
    {
      noteId: 'n2',
      title: 'Second note',
      html:
        '<div class="fb2-poem"><div class="fb2-poem-title"><p>Verse title</p></div>' +
        '<div class="fb2-stanza"><p class="fb2-verse">Verse</p></div></div><p>Second text</p>',
    },
    { noteId: 'n3', html: '<p>Third text</p><p>Nested detail</p><p>Trailing note text</p>' },
  ]);
});
