import 'fake-indexeddb/auto';
import { persistedOutput } from './tests/output';
import { describe, expect, it, vi } from 'vitest';
import {
  getAsset,
  getBookChapters,
  getBookMetadata,
  getFolioDB,
  IndexedDBFallbackFileStore,
} from '@/storage/db';
import { DocParser } from './legacyWord/doc/docParser';
import { syntheticDoc } from './legacyWord/doc/docFixture';
import { ingestFromOpfs } from './ingestService';
import { AbstractLegacyWordParser } from './legacyWord/abstractLegacyWordParser';
import { WORD_CHAPTER_CHARS, type WordBlock } from './legacyWord/wordBlocks';
import type { ParseContext } from './registry';
import { RtfParser } from './rtfParser';

function context(blob: Blob, fileName: string): ParseContext {
  return { blob, pathHash: fileName, relativePath: fileName, fileName, fileSize: blob.size };
}

function renderText(html: string): string {
  const container = document.createElement('div');
  container.innerHTML = html;
  return container.textContent ?? '';
}

describe('legacy Word formats', () => {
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

  it('uses one source read per parser and returns staged metadata with late RTF details', async () => {
    const doc = syntheticDoc();
    const docRead = vi.spyOn(doc, 'arrayBuffer');
    const docBook = await new DocParser().parse(context(doc, 'staged.doc'));
    expect(docRead).toHaveBeenCalledTimes(1);
    expect(docBook.title).toBe('staged');
    expect(await getBookMetadata(docBook.pathHash)).toBeUndefined();
    expect(await getBookChapters(docBook.pathHash)).toHaveLength(1);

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

  it('rejects damaged DOC containers and unclosed RTF groups', async () => {
    await expect(
      new DocParser().ingest(context(new Blob(['not a DOC']), 'broken.doc'))
    ).rejects.toThrow('DOC');
    await expect(
      new RtfParser().ingest(context(new Blob(['{\\rtf1 broken']), 'broken.rtf'))
    ).rejects.toThrow('Unclosed RTF');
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

it('reuses the first saved image across the chapter block limit', async () => {
  const source = new ArrayBuffer(0);
  const blob = new Blob();
  vi.spyOn(blob, 'arrayBuffer').mockResolvedValue(source);
  class ImageParser extends AbstractLegacyWordParser {
    readonly format = 'doc' as const;

    protected readBlocks(bytes: Uint8Array<ArrayBuffer>) {
      expect(bytes.buffer).toBe(source);
      function* blocks(): Generator<WordBlock> {
        yield {
          kind: 'image',
          assetId: 'shared',
          blob: new Blob(['first'], { type: 'image/png' }),
        };
        for (let index = 1; index < 512; index++) yield { kind: 'paragraph', runs: [] };
        yield {
          kind: 'image',
          assetId: 'shared',
          blob: new Blob(['later'], { type: 'image/jpeg' }),
        };
      }
      return { blocks: blocks() };
    }
  }
  const book = await new ImageParser().ingest(context(blob, 'reused-image.doc'));
  const chapters = await getBookChapters(book.pathHash);
  expect(book.chapterIds).toEqual(['doc-0', 'doc-1']);
  expect(chapters.map(({ blockCount }) => blockCount)).toEqual([512, 1]);
  for (const chapter of chapters) expect(chapter.html).toContain('data-asset="shared"');
  expect((await getAsset(book.pathHash, 'shared'))?.mimeType).toBe('image/png');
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
