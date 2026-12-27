import 'fake-indexeddb/auto';
import { describe, expect, it, vi } from 'vitest';
import { getAsset, getBookChapters, getBookMetadata } from '@/storage/db';
import type { ParseContext } from '../../registry';
import { persistedOutput } from '../../tests/output';
import { syntheticDoc, syntheticWord6 } from './docFixture';
import { DocParser } from './docParser';

function context(blob: Blob, fileName: string): ParseContext {
  return { blob, pathHash: fileName, relativePath: fileName, fileName, fileSize: blob.size };
}

describe('Word 97–2003', () => {
  it('reads compressed and Unicode DOC pieces and excludes the other document stories', async () => {
    const book = await new DocParser().ingest(context(syntheticDoc(), 'Synthetic.DOC'));
    expect(await persistedOutput(book)).toMatchInlineSnapshot(`
      {
        "blocks": [
          2,
        ],
        "chapterCount": 1,
        "chapterIds": [
          "doc-0",
        ],
        "chapterWeights": [
          18,
        ],
        "format": "doc",
        "navigation": [],
        "totalChars": 18,
      }
    `);
    const chapters = await getBookChapters(book.pathHash);
    expect(book).toMatchObject({ format: 'doc', title: 'Synthetic', chapterCount: 1, toc: [] });
    expect(chapters[0]?.html).toBe(
      '<p data-block="0">Title</p><p data-block="1">Кириллица &lt;&amp;&gt;</p>'
    );
  });

  it('applies DOC formatting, keeps visible field results and stores an inline raster image', async () => {
    const book = await new DocParser().ingest(
      context(syntheticDoc({ formatted: true }), 'Formatted.doc')
    );
    const [chapter] = await getBookChapters(book.pathHash);
    expect(book.toc).toEqual([
      {
        title: 'Title',
        chapterIndex: 0,
        anchorId: 'doc-heading-0',
        id: 'doc-heading-0',
        children: [],
      },
    ]);
    expect(chapter?.html).toBe(
      '<h1 data-block="0" id="doc-heading-0"><strong>Title</strong></h1>' +
        '<div data-block="1"><img class="folio-book-image" data-asset="doc-picture-0" alt=""></div>' +
        '<p data-block="2">Кириллица &lt;&amp;&gt;</p>'
    );
    const image = await getAsset(book.pathHash, 'doc-picture-0');
    expect(image?.mimeType).toBe('image/png');
    expect(image?.blob.size).toBe(8);
  });

  it('rejects truncated regular and mini stream chains', async () => {
    const parser = new DocParser();
    const truncatedDocument = syntheticDoc().slice(0, -512);
    await expect(
      parser.ingest(context(truncatedDocument, 'Truncated-document.doc'))
    ).rejects.toThrow('Invalid Word compound file');
    await expect(
      parser.ingest(context(syntheticDoc({ truncatedTable: true }), 'Truncated-table.doc'))
    ).rejects.toThrow('Invalid Word compound file');
  });
  it('uses one source read and stages chapters separately from metadata', async () => {
    const doc = syntheticDoc();
    const docRead = vi.spyOn(doc, 'arrayBuffer');
    const docBook = await new DocParser().parse(context(doc, 'staged.doc'));
    expect(docRead).toHaveBeenCalledTimes(1);
    expect(docBook.title).toBe('staged');
    expect(await getBookMetadata(docBook.pathHash)).toBeUndefined();
    expect(await getBookChapters(docBook.pathHash)).toHaveLength(1);
  });

  it('rejects a damaged DOC container', async () => {
    await expect(
      new DocParser().ingest(context(new Blob(['not a DOC']), 'broken.doc'))
    ).rejects.toThrow('DOC');
  });
});

describe('Word 6/95', () => {
  it('decodes the Cyrillic main story and retains visible field results and controls', async () => {
    const blob = await syntheticWord6({
      main:
        'Книга\r\r\x13outer\x13inner\x14hidden result\x15\x14Результат\x15\x01\r' +
        'Строка\x0bперенос\x1eдефис\x1fперенос\t<&>\x07Последний абзац',
      footnotes: 'Excluded footnote\r',
      flags: 0x0008,
    });
    const book = await new DocParser().ingest(context(blob, 'Cyrillic.doc'));
    const [chapter] = await getBookChapters(book.pathHash);
    expect(book).toMatchObject({ format: 'doc', title: 'Cyrillic', chapterCount: 1, toc: [] });
    expect(chapter?.html).toBe(
      '<p data-block="0">Книга</p><p data-block="1"><br></p>' +
        '<p data-block="2">Результат</p>' +
        '<p data-block="3">Строка<br>перенос\u2011дефис\u00adперенос\t&lt;&amp;&gt;</p>' +
        '<p data-block="4">Последний абзац</p>'
    );
  });

  it.each([0x66, 0x68, 0x69])('decodes Western text from FIB version %i', async (version) => {
    const blob = await syntheticWord6({ version, main: 'Café “édition”\r', lid: 0x040c });
    const book = await new DocParser().ingest(context(blob, 'Western.doc'));
    const [chapter] = await getBookChapters(book.pathHash);
    expect(chapter?.html).toBe('<p data-block="0">Café “édition”</p>');
  });

  it('keeps field state across decode chunks and splits long paragraphs into bounded chapters', async () => {
    const start = 'a'.repeat(32760);
    const end = 'b'.repeat(10000);
    const blob = await syntheticWord6({
      main: start + '\x13hidden instruction\x14' + end + '\x15\r',
    });
    const book = await new DocParser().ingest(context(blob, 'Long.doc'));
    const chapters = await getBookChapters(book.pathHash);
    expect(chapters.map((chapter) => chapter.charCount)).toEqual([40960, 1800]);
    expect(chapters.map((chapter) => chapter.html.replace(/<[^>]+>/g, '')).join('')).toBe(
      start + end
    );
  });

  it.each([
    ['text overlaps the FIB', 24, 256],
    ['text ends before it starts', 28, 767],
    ['text ends outside the stream', 28, 4097],
    ['main story ends beyond fcMac', 52, 50],
    ['main story is empty', 52, 0],
    ['main story has a negative signed length', 52, 0xffffffff],
  ])('rejects a damaged range when %s', async (_label, offset, value) => {
    const blob = await syntheticWord6({
      changeHeader: (fib) => fib.setUint32(offset, value, true),
    });
    await expect(new DocParser().ingest(context(blob, 'Invalid.doc'))).rejects.toThrow(
      'Invalid Word document structure'
    );
  });

  it.each([
    [0x0100, 'Encrypted DOC files are unsupported'],
    [0x8000, 'Encrypted DOC files are unsupported'],
    [0x0004, 'Fast-saved Word 6/95 DOC files are unsupported'],
    [0x0010, 'Fast-saved Word 6/95 DOC files are unsupported'],
    [0x1000, 'Unsupported DOC version'],
  ])('rejects unsupported flags %i', async (flags, message) => {
    const blob = await syntheticWord6({ flags });
    await expect(new DocParser().ingest(context(blob, 'Unsupported.doc'))).rejects.toThrow(message);
  });
});
