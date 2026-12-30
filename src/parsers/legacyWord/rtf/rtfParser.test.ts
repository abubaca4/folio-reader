import 'fake-indexeddb/auto';
import { describe, expect, it, vi } from 'vitest';
import {
  getAsset,
  getBookChapters,
  getBookMetadata,
  getFolioDB,
  IndexedDBFallbackFileStore,
} from '@/storage/db';
import { ingestFromOpfs } from '../../import/ingest';
import { renderMetafile } from '../../metafile/renderMetafile';
import type { ParseContext } from '../../registry';
import { persistedOutput } from '../../tests/output';
import { WORD_CHAPTER_CHARS } from '../wordBlocks';
import { RtfParser } from './rtfParser';

vi.mock('../../metafile/renderMetafile', { spy: true });

function context(blob: Blob, fileName: string): ParseContext {
  return { blob, pathHash: fileName, relativePath: fileName, fileName, fileSize: blob.size };
}

function renderText(html: string): string {
  const container = document.createElement('div');
  container.innerHTML = html;
  return container.textContent ?? '';
}

describe('RTF', () => {
  it('preserves inert HTTPS picture fields and hides bounded instructions', async () => {
    const rtf = String.raw`{\rtf1 Before{\field{\*\fldinst INCLUDEPICTURE "https://example.test/a.png?x=1\'26y=2" \\d \\* MERGEFORMAT}{\fldrslt}}{\field{\fldinst includepicture https://example.test/b.png}}{\field{\*\fldinst INCLUDEPICTURE "file:///private.png"}{\fldrslt Local result}}{\field{\*\fldinst INCLUDEPICTURE "https://example.test/nested.png"}{\fldrslt{\field{\*\fldinst INCLUDEPICTURE "https://example.test/inner.png"}{\fldrslt Nested result}}}}{\field{\*\fldinst INCLUDEPICTURE "https://example.test/{nested}.png"}}{\field{\*\fldinst INCLUDEPICTURE "https://example.test/${'a'.repeat(8192)}.png"}}{\header{\field{\*\fldinst INCLUDEPICTURE "https://example.test/header.png"}}}After}`;
    const book = await new RtfParser().ingest(context(new Blob([rtf]), 'LinkedFields.rtf'));
    const [chapter] = await getBookChapters(book.pathHash);
    expect(chapter?.html).toBe(
      '<p data-block="0">Before' +
        '<span data-external-image="https://example.test/a.png?x=1&amp;y=2"></span>' +
        '<span data-external-image="https://example.test/b.png"></span>' +
        'Local resultNested resultAfter</p>'
    );
  });

  it('prefers the embedded INCLUDEPICTURE result', async () => {
    const rtf = String.raw`{\rtf1{\field{\*\fldinst INCLUDEPICTURE "https://example.test/embedded.png"}{\fldrslt{\pict\pngblip 89504e470d0a1a0a0000000d4948445200000001000000010804000000b51c0c020000000b4944415478da6364f80f00010501012718e3660000000049454e44ae426082}}}}`;
    const book = await new RtfParser().ingest(context(new Blob([rtf]), 'EmbeddedField.rtf'));
    const [chapter] = await getBookChapters(book.pathHash);
    expect(chapter?.html).toContain('data-asset="rtf-picture-');
    expect(chapter?.html).not.toMatch(/data-external-image|INCLUDEPICTURE|embedded\.png/);
  });

  it('keeps linked pictures and both text runs in a styled heading', async () => {
    const rtf = String.raw`{\rtf1\outlinelevel0\b Before {\field{\*\fldinst INCLUDEPICTURE "https://example.test/a.png"}}After\par}`;
    const book = await new RtfParser().ingest(context(new Blob([rtf]), 'HeadingField.rtf'));
    const [chapter] = await getBookChapters(book.pathHash);
    expect(book.toc).toMatchObject([{ title: 'Before After', anchorId: 'rtf-heading-0' }]);
    expect(chapter?.html).toBe(
      '<h1 data-block="0" id="rtf-heading-0"><strong>Before </strong>' +
        '<span data-external-image="https://example.test/a.png"></span><strong>After</strong></h1>'
    );
  });

  it('reads RTF codepages and Unicode, supports styled headings and skips non-body destinations', async () => {
    const rtf = String.raw`{\rtf1\ansi\ansicpg1251{\stylesheet{\s1\outlinelevel0\b Heading;}}{\info{\title \'c3\'eb\'e0\'e2\'e0}{\author Author}}{\header Ignored}\pard\s1 \'c3\'eb\'e0\'e2\'e0\par\pard\plain \uc2\u1046?? {\i italic} \{<&>\} {\field{\*\fldinst OMIT}{\fldrslt Visible}} {\upr{alternative}{\*\ud Unicode}}\par}`;
    const book = await new RtfParser().ingest(context(new Blob([rtf]), 'Synthetic.RTF'));
    expect(await persistedOutput(book)).toMatchInlineSnapshot(`
      {
        "blocks": [
          2,
        ],
        "chapterCount": 1,
        "chapterIds": [
          "rtf-0",
        ],
        "chapterWeights": [
          35,
        ],
        "format": "rtf",
        "navigation": [
          [
            "rtf-heading-0",
            0,
          ],
        ],
        "totalChars": 35,
      }
    `);
    const [chapter] = await getBookChapters(book.pathHash);
    expect(book).toMatchObject({
      format: 'rtf',
      title: 'Глава',
      authors: ['Author'],
      toc: [{ title: 'Глава' }],
    });
    expect(chapter?.html).toContain(
      '<h1 data-block="0" id="rtf-heading-0"><strong>Глава</strong></h1>'
    );
    expect(chapter?.html).toContain('<em>italic</em>');
    expect(renderText(chapter!.html)).toBe('ГлаваЖ italic {<&>} Visible Unicode');
  });

  it('keeps nearby headings and scene separators inside the same chapter and discards stale titles', async () => {
    const rtf = String.raw`{\rtf1{\info{\title Old title}}\outlinelevel0 Part\par\outlinelevel1 Chapter\par\outlinelevel0 * * *\par\pard Body mentions Old title.\par}`;
    const book = await new RtfParser().ingest(context(new Blob([rtf]), 'Current Title.rtf'));
    const [chapter] = await getBookChapters(book.pathHash);
    expect(book).toMatchObject({
      title: 'Current Title',
      chapterCount: 1,
      toc: [
        {
          title: 'Part',
          anchorId: 'rtf-heading-0',
          children: [{ title: 'Chapter', anchorId: 'rtf-heading-1' }],
        },
      ],
    });
    expect(chapter?.html).toContain(
      '<p data-block="2" style="text-align:center;text-indent:0">* * *</p>'
    );
  });

  it('splits long text at a surrogate boundary without losing its contents', async () => {
    const prefix = 'a'.repeat(WORD_CHAPTER_CHARS - 1);
    const rtf = String.raw`{\rtf1\uc1 ${prefix}\u-10179?\u-8704?tail\par}`;
    const book = await new RtfParser().ingest(context(new Blob([rtf]), 'long.rtf'));
    const chapters = await getBookChapters(book.pathHash);
    expect(book.toc).toEqual([]);
    expect(chapters.map(({ charCount }) => charCount)).toEqual([prefix.length, 6]);
    expect(chapters.map(({ html }) => renderText(html)).join('')).toBe(prefix + '😀tail');
  });

  it('reads the source once and returns staged metadata with late details', async () => {
    const rtf = String.raw`{\rtf1 Earlier paragraph\par{\info{\title Late title}{\author Late author}}\outlinelevel0 Late title\par}`;
    const blob = new Blob([rtf]);
    const rtfRead = vi.spyOn(blob, 'arrayBuffer');
    const rtfBook = await new RtfParser().parse(context(blob, 'staged.rtf'));
    expect(rtfRead).toHaveBeenCalledTimes(1);
    expect(rtfBook).toMatchObject({
      title: 'Late title',
      authors: ['Late author'],
      chapterIds: ['rtf-0'],
      toc: [{ anchorId: 'rtf-heading-0', chapterIndex: 0 }],
    });
    expect(await getBookMetadata(rtfBook.pathHash)).toBeUndefined();
    expect(await getBookChapters(rtfBook.pathHash)).toHaveLength(1);
  });
});

it('discards the replacement stage when an RTF source read is cancelled', async () => {
  const store = new IndexedDBFallbackFileStore();
  const fileName = 'cancelled-read.rtf';
  const req = { opfsKey: fileName, relativePath: fileName, fileName };
  await store.writeBytes(req.opfsKey, new TextEncoder().encode(String.raw`{\rtf1 Original\par}`));
  const result = await ingestFromOpfs(req, store);
  if (result.kind !== 'book') throw new Error('Expected book');
  const original = result.metadata;
  const originalChapters = await getBookChapters(original.pathHash);
  const db = await getFolioDB();
  const bookKeys = await db.getAllKeys('books');
  const chapterKeys = await db.getAllKeys('chapters');

  const controller = new AbortController();
  const replacement = new Blob();
  vi.spyOn(store, 'getFile').mockResolvedValueOnce(replacement);
  vi.spyOn(replacement, 'arrayBuffer').mockImplementationOnce(async () => {
    expect(await db.count('books')).toBe(bookKeys.length + 1);
    controller.abort();
    return new ArrayBuffer(0);
  });
  const onProgress = vi.fn();
  await expect(
    ingestFromOpfs({ ...req, signal: controller.signal, onProgress }, store)
  ).rejects.toMatchObject({ name: 'AbortError' });
  expect(onProgress).not.toHaveBeenCalled();
  expect(await db.getAllKeys('books')).toEqual(bookKeys);
  expect(await db.getAllKeys('chapters')).toEqual(chapterKeys);
  expect(await getBookMetadata(original.pathHash)).toEqual(original);
  expect(await getBookChapters(original.pathHash)).toEqual(originalChapters);
  expect(await (await store.getFile(req.opfsKey))?.text()).toBe(String.raw`{\rtf1 Original\par}`);
});

it('stores an inline RTF image without losing subsequent text', async () => {
  const rtf = String.raw`{\rtf1 Before{\pict\pngblip 89504e470d0a1a0a0000000d4948445200000001000000010804000000b51c0c020000000b4944415478da6364f80f00010501012718e3660000000049454e44ae426082}After}`;
  const book = await new RtfParser().ingest(context(new Blob([rtf]), 'inline.rtf'));
  const [chapter] = await getBookChapters(book.pathHash);
  const id = chapter!.html.match(/data-asset="([^"]+)"/)?.[1];
  expect(id).toBeTruthy();
  expect((await getAsset(book.pathHash, id!))?.blob.type).toBe('image/png');
  expect(renderText(chapter!.html)).toBe('BeforeAfter');
});

it.each([
  ['wmetafile8', 'image/wmf', true],
  ['wmfblip', 'image/wmf', true],
  ['emfblip', 'image/emf', true],
  ['emfblip', 'image/emf', false],
])('handles inline %s pictures and keeps surrounding text', async (control, mimeType, valid) => {
  const picture = Uint8Array.of(0x7b, 0x5c, 0x7d, 0x01);
  const render = vi.mocked(renderMetafile).mockImplementation(async (_job, source) => {
    expect(source.type).toBe(mimeType);
    expect(source).toBeInstanceOf(Blob);
    expect(new Uint8Array(await (source as Blob).arrayBuffer())).toEqual(picture);
    if (valid) return new Blob(['<svg/>'], { type: 'image/svg+xml' });
  });
  try {
    const rtf = new Blob(
      control === 'emfblip'
        ? [`{\\rtf1 Before{\\pict\\${control}\\bin4 `, picture, '}After}']
        : [`{\\rtf1 Before{\\pict\\${control} 7b5c7d01}After}`]
    );
    const book = await new RtfParser().parse(context(rtf, `${control}-${valid}.rtf`));
    const [chapter] = await getBookChapters(book.pathHash);
    expect(renderText(chapter!.html)).toBe('BeforeAfter');
    expect(render).toHaveBeenCalledOnce();
    const id = chapter!.html.match(/data-asset="([^"]+)"/)?.[1];
    if (valid)
      expect(await getAsset(book.pathHash, id!)).toMatchObject({ mimeType: 'image/svg+xml' });
    else expect(id).toBeUndefined();
  } finally {
    render.mockRestore();
  }
});

it('restores nested formatting and decodes escaped bytes across the text buffer', async () => {
  const prefix = 'a'.repeat(8191);
  const rtf = String.raw`{\rtf1\ansicpg65001 ${prefix}\'d0\'96\par{\b Bold {\i both} bold}\par}`;
  const book = await new RtfParser().ingest(context(new Blob([rtf]), 'nested-formatting.rtf'));
  const [chapter] = await getBookChapters(book.pathHash);
  expect(renderText(chapter!.html)).toBe(prefix + 'ЖBold both bold');
  expect(chapter?.html).toContain(
    '<strong>Bold </strong><em><strong>both</strong></em><strong> bold</strong>'
  );
});

it('skips Unicode fallback controls and restores the enclosing fallback count', async () => {
  const rtf = String.raw`{\rtf1\uc1 {\uc3\u1046\'3f\~\bin3 {?}}\u1040?end}`;
  const book = await new RtfParser().ingest(context(new Blob([rtf]), 'unicode-fallback.rtf'));
  const [chapter] = await getBookChapters(book.pathHash);
  expect(renderText(chapter!.html)).toBe('ЖАend');
});

it('stores binary pictures at the size limit and discards larger pictures', async () => {
  const limit = 32 * 1024 * 1024;
  const bytes = new Uint8Array(limit + 1);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  bytes.set([123, 92, 125], 8);
  const binaryPicture = (length: number) =>
    new Blob([
      String.raw`{\rtf1 Before{\pict\pngblip\bin${length} `,
      bytes.subarray(0, length),
      '}After}',
    ]);
  const parser = new RtfParser();
  const valid = await parser.ingest(context(binaryPicture(limit), 'picture-limit.rtf'));
  const [validChapter] = await getBookChapters(valid.pathHash);
  const id = validChapter?.html.match(/data-asset="([^"]+)"/)?.[1];
  expect(id).toBeTruthy();
  expect((await getAsset(valid.pathHash, id!))?.blob.size).toBe(limit);
  expect(renderText(validChapter!.html)).toBe('BeforeAfter');
  const oversized = await parser.ingest(context(binaryPicture(limit + 1), 'oversized-picture.rtf'));
  const [oversizedChapter] = await getBookChapters(oversized.pathHash);
  expect(oversizedChapter?.html).not.toContain('data-asset');
  expect(renderText(oversizedChapter!.html)).toBe('BeforeAfter');
});

it.each([
  ['unclosed groups', String.raw`{\rtf1 broken`, 'Unclosed RTF group'],
  ['overly deep groups', '{\\rtf1' + '{'.repeat(2048), 'RTF group nesting limit exceeded'],
  [
    'truncated binary content',
    String.raw`{\rtf1{\pict\pngblip\bin10 Abc}}`,
    'Invalid RTF binary data',
  ],
])('rejects %s', async (_label, rtf, error) => {
  await expect(new RtfParser().ingest(context(new Blob([rtf]), 'broken.rtf'))).rejects.toThrow(
    error
  );
});
