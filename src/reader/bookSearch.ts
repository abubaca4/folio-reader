import { runWorkerSearch } from '@/workers/parserQueries';
import type { SearchBookOptions } from './bookSearchScan';

export type { SearchBookOptions } from './bookSearchScan';

export function searchBook(options: SearchBookOptions) {
  if (!options.query.trim() || !options.book.chapterCount || options.signal?.aborted) {
    return Promise.resolve([]);
  }
  return runWorkerSearch(options);
}
