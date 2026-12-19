import { getFolioDB } from '@/storage/db';
import { isSameCachedEdition } from '@/storage/replacement/commit';
import { mergeBookmarks } from '@/sync/conflictResolution';
import type { BookMetadata, BookStateRecord } from '@/types/book';

export async function saveReaderState(
  edition: BookMetadata,
  next: BookStateRecord,
  moved?: boolean
) {
  const tx = (await getFolioDB()).transaction(['states', 'books'], 'readwrite');
  const states = tx.objectStore('states');
  if (!isSameCachedEdition(edition, await tx.objectStore('books').get(next.pathHash))) {
    await tx.done;
    return false;
  }
  const current = moved === undefined ? undefined : await states.get(next.pathHash);
  if (current) {
    Object.assign(next, mergeBookmarks(current, next));
    next.perBookOverrides = current.perBookOverrides;
    next.syncBookId ??= current.syncBookId;
    if (!moved) {
      next.percent = current.percent;
      next.anchor = current.anchor;
    }
  }
  await states.put(next);
  await tx.done;
  return true;
}
