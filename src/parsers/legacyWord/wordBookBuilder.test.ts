import 'fake-indexeddb/auto';
import { expect, it, vi } from 'vitest';
import { getAsset, getBookChapters } from '@/storage/db';
import type { ParseContext } from '../registry';
import { AbstractLegacyWordParser } from './abstractLegacyWordParser';
import type { WordBlock } from './wordBlocks';

function context(blob: Blob, fileName: string): ParseContext {
  return { blob, pathHash: fileName, relativePath: fileName, fileName, fileSize: blob.size };
}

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
