import { BookParseError } from '@/parsers/import/bookParseError';
import { translateTextState } from '@/parsers/refresh/translateTextState';
import { getBookChapters, getBookMetadata } from '@/storage/db';
import { isSameCachedEdition } from '@/storage/replacement/commit';
import { readCachedEdition } from '@/sync/replacement/openedEdition';
import type { BookMetadata, BookStateRecord, ReadingAnchor } from '@/types/book';

export function getAnchorSignature(
  anchor?: Pick<ReadingAnchor, 'chapterIndex' | 'blockIndex' | 'charOffset'>
): string | null {
  if (!anchor) return null;
  return `${anchor.chapterIndex}:${anchor.blockIndex}:${anchor.charOffset}`;
}

export async function readReaderEdition(requested: BookMetadata, isActive: () => boolean) {
  while (isActive()) {
    const snapshot = await readCachedEdition(requested.pathHash);
    if (!snapshot) throw new BookParseError(requested.fileName, 'Cached book removed');
    const { metadata, state } = snapshot;
    const [savedState, legacyChapters] = await Promise.all([
      state && (translateTextState(metadata, state) ?? state),
      metadata.format === 'fb2' && !metadata.chapterWeights
        ? getBookChapters(metadata.pathHash)
        : undefined,
    ]);
    const current = await getBookMetadata(metadata.pathHash);
    if (isSameCachedEdition(metadata, current)) return { metadata, savedState, legacyChapters };
  }
}

export async function reconcileReaderEdition(
  book: BookMetadata,
  adopt: (metadata: BookMetadata, state?: BookStateRecord) => void
) {
  // Read after subscribing so a publication is either in the snapshot or delivered as an event.
  const live = await readCachedEdition(book.pathHash);
  if (live && !isSameCachedEdition(book, live.metadata)) adopt(live.metadata, live.state);
}
