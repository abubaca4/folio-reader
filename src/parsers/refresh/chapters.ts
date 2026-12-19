import { resolveChapterIndexForAnchor } from '@/reader/anchor';
import { getFolioDB } from '@/storage/db';
import { isSameCachedEdition } from '@/storage/replacement/commit';
import { isFixedPageFormat, type BookMetadata, type ChapterRecord } from '@/types/book';

export function isReadableChapter(chapter?: ChapterRecord): chapter is ChapterRecord {
  return (
    typeof chapter?.html === 'string' &&
    chapter.html.trim().length > 0 &&
    typeof chapter.chapterId === 'string' &&
    Number.isInteger(chapter.charCount) &&
    chapter.charCount >= 0 &&
    Number.isInteger(chapter.blockCount) &&
    chapter.blockCount >= 0
  );
}

export async function inspectChapters(book: BookMetadata, repairChapter?: number) {
  if (book.format === 'epub' || isFixedPageFormat(book.format))
    return { readable: true, repair: false };
  const tx = (await getFolioDB()).transaction(['books', 'chapters', 'states']);
  const current = await tx.objectStore('books').get(book.pathHash);
  if (!isSameCachedEdition(book, current)) return { readable: false, repair: false };
  const state = await tx.objectStore('states').get(book.pathHash);
  const start = state?.anchor ? resolveChapterIndexForAnchor(book, state.anchor) : 0;
  const chapters = tx.objectStore('chapters');
  const readable = isReadableChapter(await chapters.get([book.pathHash, start]));
  const requested =
    repairChapter !== undefined && repairChapter >= 0 && repairChapter < book.chapterCount
      ? repairChapter
      : start;
  const targetReadable =
    requested === start
      ? readable
      : isReadableChapter(await chapters.get([book.pathHash, requested]));
  const range = IDBKeyRange.bound(
    [book.pathHash, 0],
    [book.pathHash, Math.max(0, book.chapterCount - 1)]
  );
  const covered = await chapters.count(range);
  await tx.done;
  return { readable, repair: !targetReadable || covered !== book.chapterCount };
}
