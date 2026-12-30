import 'fake-indexeddb/auto';
import { deflateSync } from 'node:zlib';
import { describe, expect, it, vi } from 'vitest';
import { getAsset, getBookChapters, getBookMetadata } from '@/storage/db';
import { renderMetafile } from '../../metafile/renderMetafile';
import type { ParseContext } from '../../registry';
import { persistedOutput } from '../../tests/output';
import {
  syntheticDoc,
  syntheticFastSavedWord6,
  syntheticFlatWord,
  syntheticWord6,
} from './docFixture';
import { DocParser } from './docParser';

vi.mock('../../metafile/renderMetafile', { spy: true });

function officeArtPicture({
  emf = false,
  compressed = false,
  expectedSize = 8,
  payload,
}: {
  emf?: boolean;
  compressed?: boolean;
  expectedSize?: number;
  payload: Uint8Array;
}): Uint8Array<ArrayBuffer> {
  const bytes = compressed ? deflateSync(payload) : payload;
  const record = emf ? 68 + 36 + 8 : 68;
  const header = record + 8 + (emf ? 32 : 16);
  const picture = new Uint8Array(header + 34 + bytes.length);
  const view = new DataView(picture.buffer);
  view.setUint32(0, picture.length, true);
  view.setUint16(4, 68, true);
  if (emf) {
    view.setUint16(70, 0xf007, true);
    view.setUint32(72, picture.length - 76, true);
  }
  view.setUint16(record, (emf ? 0x3d5 : 0x216) << 4, true);
  view.setUint16(record + 2, emf ? 0xf01a : 0xf01b, true);
  view.setUint32(record + 4, picture.length - record - 8, true);
  view.setUint32(header, expectedSize, true);
  view.setUint32(header + 28, bytes.length, true);
  picture.set([compressed ? 0 : 0xfe, 0xfe], header + 32);
  picture.set(bytes, header + 34);
  return picture;
}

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

  it('prefers a cached embedded picture inside an INCLUDEPICTURE result', async () => {
    const blob = syntheticDoc({
      formatted: true,
      pictureMarker: '\x13INCLUDEPICTURE "https://example.test/embedded.png"\x14\x01\x15',
    });
    const book = await new DocParser().ingest(context(blob, 'EmbeddedField.doc'));
    const [chapter] = await getBookChapters(book.pathHash);
    expect(chapter?.html).toContain('data-asset="doc-picture-0"');
    expect(chapter?.html).not.toMatch(/data-external-image|INCLUDEPICTURE|embedded\.png/);
  });

  it('keeps linked pictures inside formatted headings and preserves the full TOC title', async () => {
    const blob = syntheticDoc({
      formatted: true,
      formattedHeading: 'Before \x13INCLUDEPICTURE "https://example.test/a.png"\x14\x15After',
    });
    const book = await new DocParser().ingest(context(blob, 'HeadingField.doc'));
    const [chapter] = await getBookChapters(book.pathHash);
    expect(book.toc).toMatchObject([{ title: 'Before After', anchorId: 'doc-heading-0' }]);
    expect(chapter?.html).toContain(
      '<h1 data-block="0" id="doc-heading-0"><strong>Before </strong>' +
        '<span data-external-image="https://example.test/a.png"></span><strong>After</strong></h1>'
    );
  });

  it.each([
    { emf: false, compressed: false, expectedSize: 8, rendered: true },
    { emf: true, compressed: true, expectedSize: 8, rendered: true },
    { emf: true, compressed: true, expectedSize: 7, rendered: false },
    { emf: true, compressed: true, expectedSize: 9, rendered: false },
    { emf: true, compressed: true, expectedSize: 4 * 1024 * 1024 + 1, rendered: false },
  ])('stages an OfficeArt picture with options %o', async ({ rendered, ...options }) => {
    const payload = Uint8Array.of(1, 2, 3, 4, 5, 6, 7, 8);
    const render = vi.mocked(renderMetafile).mockImplementation(async (_job, source) => {
      const blob = source instanceof Blob ? source : await source.read();
      if (!blob) return undefined;
      expect(blob.type).toBe(options.emf ? 'image/emf' : 'image/wmf');
      expect(new Uint8Array(await blob.arrayBuffer())).toEqual(payload);
      return new Blob(['<svg/>'], { type: 'image/svg+xml' });
    });
    try {
      const picture = officeArtPicture({ ...options, payload });
      const source = syntheticDoc({ formatted: true, picture });
      const fileName = `OfficeArt-${options.emf}-${options.expectedSize}.doc`;
      const book = await new DocParser().parse(context(source, fileName));
      const [chapter] = await getBookChapters(book.pathHash);
      expect(chapter?.html).toContain('Title');
      expect(chapter?.html).toContain('&lt;&amp;&gt;');
      expect(chapter?.html.includes('data-asset="doc-picture-0"')).toBe(rendered);
      expect(await getBookMetadata(book.pathHash)).toBeUndefined();
      const asset = await getAsset(book.pathHash, 'doc-picture-0');
      if (rendered) expect(asset).toMatchObject({ mimeType: 'image/svg+xml' });
      else expect(asset).toBeUndefined();
      expect(render).toHaveBeenCalledTimes(options.expectedSize > 4 * 1024 * 1024 ? 0 : 1);
    } finally {
      render.mockRestore();
    }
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

describe('Flat Word for Windows 1/2', () => {
  it('keeps safe external picture fields with empty or absent results and rejects ambiguous fields', async () => {
    const main =
      'Before' +
      '\x13 INCLUDEPICTURE "https://example.test/a.png?x=1&y=2" \\d \\* MERGEFORMAT \x14\x15' +
      '\x13includepicture https://example.test/b.png\x15' +
      '\x13INCLUDEPICTURE "C:\\private.png"\x14Local result\x15' +
      '\x13HYPERLINK "https://example.test/other.png"\x14Link result\x15' +
      '\x13INCLUDEPICTURE "https://example.test/nested.png"\x14\x13inner\x14Nested result\x15\x15' +
      '\x13INCLUDEPICTURE "https://example.test/' +
      'a'.repeat(8192) +
      '.png"\x15After';
    const book = await new DocParser().ingest(
      context(syntheticFlatWord({ main }), 'LinkedFields.doc')
    );
    const [chapter] = await getBookChapters(book.pathHash);
    expect(chapter?.html).toBe(
      '<p data-block="0">Before' +
        '<span data-external-image="https://example.test/a.png?x=1&amp;y=2"></span>' +
        '<span data-external-image="https://example.test/b.png"></span>' +
        'Local resultLink resultNested resultAfter</p>'
    );
  });

  it.each([1, 2])('reads the main story from Word %i', async (version) => {
    const blob = syntheticFlatWord({
      version,
      main: 'Café\r\n\r\n\x13instruction\x14Result\x15\x01\r\nLast paragraph',
      footnotes: 'Excluded footnote\r\n',
    });
    const book = await new DocParser().ingest(context(blob, 'Flat.doc'));
    const [chapter] = await getBookChapters(book.pathHash);
    expect(chapter?.html).toBe(
      '<p data-block="0">Café</p><p data-block="1"><br></p>' +
        '<p data-block="2">Result</p><p data-block="3">Last paragraph</p>'
    );
  });

  it('treats a CRLF split between decode chunks as one paragraph break', async () => {
    const start = 'a'.repeat(32767);
    const blob = syntheticFlatWord({ main: start + '\r\nEnd\r\n' });
    const book = await new DocParser().ingest(context(blob, 'Chunked.doc'));
    const [chapter] = await getBookChapters(book.pathHash);
    expect(chapter?.html).toBe(`<p data-block="0">${start}</p><p data-block="1">End</p>`);
  });

  it.each([
    [24, 383],
    [28, 1024],
    [52, 0],
    [52, 0xffffffff],
  ])('rejects a damaged range at FIB offset %i (value %i)', async (offset, value) => {
    const blob = syntheticFlatWord({ changeHeader: (fib) => fib.setUint32(offset, value, true) });
    await expect(new DocParser().ingest(context(blob, 'Damaged.doc'))).rejects.toThrow(
      'Invalid Word document structure'
    );
  });

  it.each([
    [0x0100, 'Encrypted DOC files are unsupported'],
    [0x0014, 'Unsupported DOC version'],
  ])('rejects unsupported flags %i', async (flags, message) => {
    const blob = syntheticFlatWord({ changeHeader: (fib) => fib.setUint16(10, flags, true) });
    await expect(new DocParser().ingest(context(blob, 'Unsupported.doc'))).rejects.toThrow(message);
  });
});

describe('Word 6/95', () => {
  it('discards a linked picture whose encoded marker exceeds the chapter size limit', async () => {
    const blob = await syntheticWord6({
      main: `Before\x13INCLUDEPICTURE "https://example.test/${'Ж'.repeat(7000)}.png"\x15After\r`,
    });
    const book = await new DocParser().ingest(context(blob, 'OversizedField.doc'));
    const [chapter] = await getBookChapters(book.pathHash);
    expect(chapter?.html).toBe('<p data-block="0">BeforeAfter</p>');
  });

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
    [0x0004, 'Invalid Word document structure'],
    [0x0010, 'Unsupported DOC version'],
    [0x1000, 'Unsupported DOC version'],
  ])('rejects unsupported flags %i', async (flags, message) => {
    const blob = await syntheticWord6({ flags });
    await expect(new DocParser().ingest(context(blob, 'Unsupported.doc'))).rejects.toThrow(message);
  });
});

describe('Fast-saved Word 6/95', () => {
  it('captures an INCLUDEPICTURE instruction across physically out-of-order pieces', async () => {
    const blob = await syntheticFastSavedWord6({
      first: 'Before\x13 INCLUDEPICTURE "https://example.',
      second: 'test/picture.png" \x14\x15After',
    });
    const book = await new DocParser().ingest(context(blob, 'SplitField.doc'));
    const [chapter] = await getBookChapters(book.pathHash);
    expect(chapter?.html).toBe(
      '<p data-block="0">Before' +
        '<span data-external-image="https://example.test/picture.png"></span>After</p>'
    );
  });

  it('reads physical pieces in logical order and retains the field result across pieces', async () => {
    const blob = await syntheticFastSavedWord6();
    const book = await new DocParser().ingest(context(blob, 'Fast.doc'));
    const [chapter] = await getBookChapters(book.pathHash);
    expect(chapter?.html).toBe(
      '<p data-block="0">Start</p><p data-block="1">Café</p><p data-block="2">End</p>'
    );
  });

  it.each([
    [352, 32],
    [356, 37],
    [356, 0xffffffff],
  ])('rejects invalid CLX location at FIB offset %i (value %i)', async (offset, value) => {
    const blob = await syntheticFastSavedWord6({
      changeHeader: (fib) => fib.setUint32(offset, value, true),
    });
    await expect(new DocParser().ingest(context(blob, 'Bad CLX.doc'))).rejects.toThrow(
      'Invalid Word document structure'
    );
  });

  it.each([
    ['a truncated Prc', 1, 0xffff],
    ['a short Pcdt', 6, 27],
    ['nonzero first CP', 10, 1],
    ['non-increasing CPs', 14, 0],
    ['insufficient final CP', 18, 15],
    ['an FC inside the FIB', 24, 250],
    ['an FC outside the stream', 24, 4095],
    ['an FC inside the CLX', 24, 2048],
  ])('rejects %s', async (_label, offset, value) => {
    const blob = await syntheticFastSavedWord6({
      changeClx: (clx) => clx.setUint32(offset, value, true),
    });
    await expect(new DocParser().ingest(context(blob, 'Bad PCD.doc'))).rejects.toThrow(
      'Invalid Word document structure'
    );
  });
});
