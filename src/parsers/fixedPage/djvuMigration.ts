import { getPlatform } from '@/platform';
import { getBookMetadata, getFolioDB } from '@/storage/db';
import { matchesReplacementEdition } from '@/storage/replacement/commit';
import type { BookMetadata, TocItem } from '@/types/book';
import type { DjvuOutlineResult } from '@/workers/djvuProtocol';
import { parserVersion } from '../core/parserVersion';
import { DjvuWorkerClient } from './djvuWorkerClient';
function hasValidatedOutline(book: BookMetadata) {
  if (book.djvuOutlineChecked !== true || !Array.isArray(book.toc) || !book.toc.length)
    return false;
  const ids = new Set<string>();
  function valid(item: TocItem, depth: number): boolean {
    if (
      !item ||
      depth > 64 ||
      ids.size >= 65_535 ||
      typeof item.id !== 'string' ||
      !item.id ||
      ids.has(item.id) ||
      typeof item.title !== 'string' ||
      !item.title.trim() ||
      !Number.isSafeInteger(item.chapterIndex) ||
      item.chapterIndex < 0 ||
      item.chapterIndex >= book.chapterCount ||
      !Array.isArray(item.children)
    )
      return false;
    ids.add(item.id);
    for (const child of item.children) {
      if (!valid(child, depth + 1)) return false;
    }
    return true;
  }
  for (const item of book.toc) {
    if (!valid(item, 0)) return false;
  }
  return true;
}

async function readCachedOutline(blob: Blob, numPages: number) {
  const client = new DjvuWorkerClient();
  try {
    return await client.request<DjvuOutlineResult>({ type: 'outline', blob, numPages });
  } finally {
    client.destroy();
  }
}

export async function migrateDjvuV5Outline(meta: BookMetadata): Promise<BookMetadata> {
  const book = await getBookMetadata(meta.pathHash);
  if (!matchesReplacementEdition(meta, book))
    throw new DOMException('Cached edition changed', 'AbortError');
  if (!book.opfsKey) return book;
  const blob = await getPlatform().fileStore.getFile(book.opfsKey);
  if (!blob?.size) return book;
  const outline = hasValidatedOutline(book)
    ? undefined
    : await readCachedOutline(blob, book.chapterCount);

  const db = await getFolioDB();
  const tx = db.transaction('books', 'readwrite');
  const current = await tx.store.get(book.pathHash);
  if (matchesReplacementEdition(book, current) && (outline || hasValidatedOutline(current))) {
    if (outline) current.toc = outline.toc;
    current.parserVersion = parserVersion('djvu');
    delete current.djvuOutlineChecked;
    await tx.store.put(current);
  }
  await tx.done;
  if (!current) throw new DOMException('Cached edition removed', 'AbortError');
  return current;
}
