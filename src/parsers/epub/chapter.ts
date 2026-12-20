import { getPlatform } from '@/platform';
import type { LocalFileStore } from '@/platform/types';
import { getAsset, getChapter } from '@/storage/db';
import { publishDeferred } from '@/storage/replacement/deferred';
import type { BookMetadata, ChapterRecord } from '@/types/book';
import { unpackEpub } from '../archive/epubMember';
import { withEpubEntries, type EpubEntryLookup } from '../packages/epubEntries';
import { readZipEntryBlob } from '../packages/zipReader';
import { readChapterContent } from './chapterContent';
import { epubChapterRequest, type EpubChapterRequest } from './chapterRequest';
import { guessMimeFromPath } from './mime';

export function loadEpubChapter(
  book: BookMetadata,
  chapterIndex: number,
  fileStore: LocalFileStore = getPlatform().fileStore
): Promise<ChapterRecord> {
  return readEpubChapter(epubChapterRequest(book, chapterIndex), fileStore);
}

async function cacheChapterAssets(
  book: EpubChapterRequest,
  paths: readonly string[],
  findEntry: EpubEntryLookup
) {
  for (const assetId of paths) {
    if (await getAsset(book.pathHash, assetId)) continue;
    const entry = findEntry(assetId);
    if (!entry) continue;
    const mimeType = guessMimeFromPath(assetId);
    const blob = await readZipEntryBlob(entry, mimeType);
    // Persist each image before inflating the next (some spines contain entire comics).
    await publishDeferred(book, { asset: { pathHash: book.pathHash, assetId, mimeType, blob } });
  }
}

export async function readEpubChapter(
  book: EpubChapterRequest,
  fileStore: LocalFileStore
): Promise<ChapterRecord> {
  const { chapterIndex, spineHref } = book;
  const cached = await getChapter(book.pathHash, chapterIndex);
  if (cached) return cached;
  if (!spineHref) throw new Error(`EPUB spine index ${chapterIndex} out of bounds`);
  if (!book.opfsKey) throw new Error(`EPUB book ${book.pathHash} has no OPFS archive key`);

  const archiveBlob = await fileStore.getFile(book.opfsKey);
  if (!archiveBlob) throw new Error(`Missing OPFS file for EPUB: ${book.opfsKey}`);
  const epubBlob = await unpackEpub(archiveBlob, book.archiveInnerPath, book.zipCodepage);
  if (!epubBlob) throw new Error(`Inner EPUB entry not found: ${book.archiveInnerPath}`);

  return withEpubEntries(epubBlob, async (findEntry) => {
    const entry = findEntry(spineHref);
    if (!entry) throw new Error(`Missing EPUB chapter entry: ${spineHref}`);

    const { chapter, referencedAssets, footnotes } = await readChapterContent(
      entry,
      book.pathHash,
      chapterIndex,
      spineHref,
      book.fallbackTitle
    );
    await cacheChapterAssets(book, referencedAssets, findEntry);
    await publishDeferred(book, { chapter, notes: footnotes });
    return chapter;
  });
}
