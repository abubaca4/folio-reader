import 'fake-indexeddb/auto';
import { getAsset, getBookMetadata, getFootnote, putChaptersBatch } from '@/storage/db';
import { expect, it, vi } from 'vitest';
import { AbstractBookParser, type ParseJob } from '../core/abstractBookParser';
import { BoundedBookWriter } from '../core/boundedBookWriter';

vi.mock('@/storage/db', { spy: true });

function chapter(index: number) {
  return {
    chapterIndex: index,
    chapterId: `chapter-${index}`,
    charCount: 1,
    cumulativeCharOffset: index,
    title: '',
    html: '<p>x</p>',
    blockCount: 1,
  };
}

it('writes bounded batches and makes the current staged chapter available for links', async () => {
  const pathHash = 'writer-stage';
  const writer = new BoundedBookWriter(pathHash);
  for (let index = 0; index < 7; index++) expect(writer.chapter(chapter(index))).toBeUndefined();
  const batch = writer.chapter(chapter(7));
  expect(batch).toBeInstanceOf(Promise);
  expect(() => writer.chapter(chapter(8))).toThrow(/Wait/);
  await batch;
  writer.chapter(chapter(8));
  expect(await writer.readChapter(8)).toEqual({ ...chapter(8), pathHash });

  writer.footnote({ noteId: 'note', html: 'note text' });
  await writer.asset({ assetId: 'cover', blob: new Blob(['img']), mimeType: 'image/png' });
  await writer.flush();
  expect(await getFootnote(pathHash, 'note')).toMatchObject({ pathHash, html: 'note text' });
  expect(await getAsset(pathHash, 'cover')).toMatchObject({ pathHash, mimeType: 'image/png' });
  expect(await getBookMetadata(pathHash)).toBeUndefined();
});

it('settles started writes and releases resources before reporting a parse failure', async () => {
  let finishWrite!: () => void;
  const pending = new Promise<void>((resolve) => {
    finishWrite = resolve;
  });
  const write = vi.mocked(putChaptersBatch).mockReturnValue(pending);
  const finished = vi.fn();
  const failure = new Error('format error');
  const cleaned = vi.fn();
  class FailingParser extends AbstractBookParser {
    readonly format = 'txt';

    protected async parseBook(job: ParseJob): Promise<never> {
      job.defer(cleaned);
      for (let index = 0; index < 8; index++) job.writer.chapter(chapter(index));
      throw failure;
    }
  }

  try {
    const fileName = 'failing.txt';
    const result = new FailingParser()
      .parse({
        fileName,
        pathHash: fileName,
        relativePath: fileName,
        blob: new Blob(),
        fileSize: 0,
      })
      .catch(finished);
    await vi.waitFor(() => expect(cleaned).toHaveBeenCalledWith(true));
    expect(write).toHaveBeenCalledWith(
      Array.from({ length: 8 }, (_, index) => ({ ...chapter(index), pathHash: fileName }))
    );
    expect(finished).not.toHaveBeenCalled();
    finishWrite();
    await result;
    expect(finished).toHaveBeenCalledWith(failure);
    expect(await getBookMetadata(fileName)).toBeUndefined();
  } finally {
    finishWrite();
    write.mockRestore();
  }
});
