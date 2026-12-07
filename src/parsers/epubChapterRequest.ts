import type { BookMetadata } from '@/types/book';

// Do not clone the entire spine, TOC and progress weights on each cold page turn.
export function epubChapterRequest(book: BookMetadata, chapterIndex: number) {
  return {
    pathHash: book.pathHash,
    opfsKey: book.opfsKey,
    archiveInnerPath: book.archiveInnerPath,
    zipCodepage: book.zipCodepage,
    chapterIndex,
    spineHref: book.spineHrefs?.[chapterIndex],
    fallbackTitle: book.toc.find((item) => item.chapterIndex === chapterIndex)?.title,
  };
}

export type EpubChapterRequest = ReturnType<typeof epubChapterRequest>;
