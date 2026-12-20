import { getPlatform } from '@/platform';
import type { LocalFileStore } from '@/platform/types';
import { getChapter } from '@/storage/db';
import type { BookMetadata, ChapterRecord } from '@/types/book';
import { unpackEpub } from '../archive/epubMember';
import { withEpubEntries, type EpubEntryLookup } from '../packages/epubEntries';
import { readChapterContent } from './chapterContent';

async function openSearchArchive(blob: Blob, book: BookMetadata, signal?: AbortSignal) {
  try {
    return await unpackEpub(blob, book.archiveInnerPath, book.zipCodepage, signal);
  } catch (error) {
    if (!signal?.aborted) throw error;
  }
}

async function readSearchChapter(
  book: BookMetadata,
  chapterIndex: number,
  spineHref: string,
  findEntry: EpubEntryLookup,
  signal?: AbortSignal
) {
  const cached = await getChapter(book.pathHash, chapterIndex);
  if (signal?.aborted || cached) return cached;
  const entry = findEntry(spineHref);
  if (!entry) return;
  try {
    const { chapter } = await readChapterContent(
      entry,
      book.pathHash,
      chapterIndex,
      spineHref,
      undefined,
      signal
    );
    return chapter;
  } catch (error) {
    if (!signal?.aborted) throw error;
  }
}

/** Scan in reading order from the requested index, closing the ZIP on every exit. */
export async function scanEpubChaptersForSearch(
  book: BookMetadata,
  startChapterIndex: number,
  onChapter: (chapter: ChapterRecord) => boolean | void,
  signal?: AbortSignal,
  fileStore: LocalFileStore = getPlatform().fileStore
): Promise<void> {
  const spine = book.spineHrefs ?? [];
  if (!spine.length || !book.opfsKey || signal?.aborted) return;

  const archiveBlob = await fileStore.getFile(book.opfsKey);
  if (!archiveBlob || signal?.aborted) return;
  const epubBlob = await openSearchArchive(archiveBlob, book, signal);
  if (!epubBlob || signal?.aborted) return;

  await withEpubEntries(epubBlob, async (findEntry) => {
    for (let step = 0; step < spine.length && !signal?.aborted; step++) {
      const chapterIndex = (startChapterIndex + step) % spine.length;
      const href = spine[chapterIndex];
      if (!href) continue;
      const chapter = await readSearchChapter(book, chapterIndex, href, findEntry, signal);
      if (signal?.aborted || (chapter && onChapter(chapter) === false)) break;
    }
  });
}
