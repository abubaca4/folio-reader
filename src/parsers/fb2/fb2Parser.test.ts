import 'fake-indexeddb/auto';
import { getBookMetadata, getChapter, putChaptersBatch } from '@/storage/db';
import { expect, it, vi } from 'vitest';
import { TolerantXmlStreamParser } from '../tolerantXmlStream';
import { Fb2Parser } from './fb2Parser';

vi.mock('@/storage/db', { spy: true });

function context(blob: Blob, fileName: string) {
  return { blob, fileName, fileSize: blob.size, pathHash: fileName, relativePath: fileName };
}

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
