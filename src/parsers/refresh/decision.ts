import { parserVersion } from '../core/parserVersion';
import type { BookMetadata } from '@/types/book';

type VersionedFormat = Pick<BookMetadata, 'format' | 'parserVersion'>;

export function hasNewerParserOutput(book: VersionedFormat) {
  return (book.parserVersion ?? 0) > parserVersion(book.format);
}

export function decideRefresh(
  book: VersionedFormat & Pick<BookMetadata, 'chapterCount'>,
  reasons: { sourceChanged?: boolean; repair?: boolean; textChoice?: boolean }
) {
  if (hasNewerParserOutput(book)) return;
  if (reasons.sourceChanged) return 'source';
  if (reasons.repair || reasons.textChoice) return 'parse';
  const installed = parserVersion(book.format);
  if ((book.parserVersion ?? 0) >= installed) return;
  if (
    book.format === 'djvu' &&
    book.parserVersion === 5 &&
    installed === 6 &&
    Number.isSafeInteger(book.chapterCount) &&
    book.chapterCount > 0
  )
    return 'outline';
  return 'parse';
}
