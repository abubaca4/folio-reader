import { PARSER_VERSION } from '../core/version';
import type { BookMetadata } from '@/types/book';

export function hasNewerParserOutput(book: Pick<BookMetadata, 'parserVersion'>) {
  return (book.parserVersion ?? 0) > PARSER_VERSION;
}

export function decideRefresh(
  book: Pick<BookMetadata, 'parserVersion' | 'format' | 'djvuOutlineChecked'>,
  reasons: { sourceChanged?: boolean; repair?: boolean; textChoice?: boolean }
) {
  if (hasNewerParserOutput(book)) return;
  if (reasons.sourceChanged) return 'source';
  if ((book.parserVersion ?? 0) < PARSER_VERSION || reasons.repair || reasons.textChoice)
    return 'parse';
  if (book.format === 'djvu' && !book.djvuOutlineChecked) return 'outline';
}
