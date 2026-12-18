import { expect } from 'vitest';
import { resolveChapterIndexForAnchor } from '@/reader/anchor';
import { getBookChapters, getBookMetadata } from '@/storage/db';
import type { BookMetadata } from '@/types/book';

export async function persistedOutput(book: BookMetadata) {
  const { format, chapterIds, chapterWeights, chapterCount, totalChars, toc } = book;
  expect(await getBookMetadata(book.pathHash)).toEqual(book);
  const rows = await getBookChapters(book.pathHash);
  const deferred = ['epub', 'pdf', 'djvu'].includes(format);
  expect(rows).toHaveLength(deferred ? 0 : chapterCount);
  let offset = 0;
  for (const row of rows) {
    expect(row.pathHash).toBe(book.pathHash);
    expect(row.cumulativeCharOffset).toBe(offset);
    expect(chapterIds?.[row.chapterIndex]).toBe(row.chapterId);
    expect(resolveChapterIndexForAnchor(book, { chapterId: row.chapterId, chapterIndex: -1 })).toBe(
      row.chapterIndex
    );
    offset += row.charCount;
  }
  if (!deferred) expect(offset).toBe(totalChars);
  return {
    format,
    chapterIds,
    chapterWeights,
    chapterCount,
    totalChars,
    navigation: toc.map((item) => [item.id, item.chapterIndex]),
    blocks: rows.map((row) => row.blockCount),
  };
}
