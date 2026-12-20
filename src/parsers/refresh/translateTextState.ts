import { getPlatform } from '@/platform';
import type { BookMetadata, BookStateRecord, ReadingAnchor } from '@/types/book';
import { dispatch, getParserWorker } from '@/workers/parserTransport';

export function translateTextState(
  book: BookMetadata,
  state: BookStateRecord
): Promise<BookStateRecord> | undefined {
  if (book.format !== 'txt' || !book.textEncoding) return;
  const differs = (anchor?: ReadingAnchor) =>
    anchor?.textEncoding && anchor.textEncoding !== book.textEncoding;
  if (!differs(state.anchor) && !state.bookmarks?.some((mark) => differs(mark.anchor))) return;
  const worker = getParserWorker();
  if (worker) return dispatch(worker, 'translateAnchors', { book, state });
  return import('../txt/textEncodingAnchors').then(({ translateSyncedAnchors }) =>
    translateSyncedAnchors(book, structuredClone(state), getPlatform().fileStore)
  );
}
