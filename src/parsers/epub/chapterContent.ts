import type { FileEntry } from '@zip.js/zip.js';
import type { ChapterRecord } from '@/types/book';
import { readEntryText } from '../packages/epubEntries';
import { sanitizeEpubXhtml } from './sanitizeXhtml';

export async function readChapterContent(
  entry: FileEntry,
  pathHash: string,
  chapterIndex: number,
  spineHref: string,
  fallbackTitle?: string,
  signal?: AbortSignal
) {
  const xhtml = await readEntryText(entry, signal);
  signal?.throwIfAborted();
  const { title, html, charCount, blockCount, referencedAssets, footnotes } = sanitizeEpubXhtml(
    xhtml,
    spineHref,
    pathHash
  );
  const chapter: ChapterRecord = {
    pathHash,
    chapterIndex,
    chapterId: spineHref,
    title: title || fallbackTitle || `Chapter ${chapterIndex + 1}`,
    html,
    charCount,
    cumulativeCharOffset: 0,
    blockCount,
  };
  return { chapter, referencedAssets, footnotes };
}
