import type { BookMetadata, ChapterRecord } from '@/types/book';
import type { ReaderLocationUpdate } from '@/types/reader';

export function activeReaderChapter(
  book: BookMetadata | null,
  loadedBook: BookMetadata | null,
  chapter: ChapterRecord | null,
  chapterIndex: number
) {
  return book === loadedBook && chapter?.chapterIndex === chapterIndex ? chapter : null;
}

export function readerEditionKey(book: BookMetadata) {
  return [
    book.pathHash,
    book.cacheGeneration,
    book.opfsKey,
    book.contentHash,
    book.providerHash,
    book.addedAt,
  ].join(':');
}

export function withTextLocation(
  book: BookMetadata,
  loc: ReaderLocationUpdate,
  cumulativeStarts: readonly number[]
): ReaderLocationUpdate {
  if (book.format !== 'txt') return loc;
  return {
    ...loc,
    anchor: {
      ...loc.anchor,
      textEncoding: book.textEncoding,
      textOffset: (cumulativeStarts[loc.chapterIndex] ?? 0) + loc.anchor.charOffset,
    },
  };
}
