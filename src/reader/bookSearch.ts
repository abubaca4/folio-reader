import { runWorkerSearch } from '@/parsers/parserClient';
import type { SearchBookOptions } from './bookSearchScan';

export { searchChapterRecord, type SearchBookOptions } from './bookSearchScan';

export function searchBook(options: SearchBookOptions) {
  if (!options.query.trim() || !options.book.chapterCount || options.signal?.aborted) {
    return Promise.resolve([]);
  }
  return runWorkerSearch(options);
}
