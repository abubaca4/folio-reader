import 'fake-indexeddb/auto';
import { describe, expect, it, vi } from 'vitest';
import { getAsset, getBookChapters, getBookMetadata } from '@/storage/db';
import type { ParseContext } from '../../registry';
import { persistedOutput } from '../../tests/output';
import { syntheticDoc } from './docFixture';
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
