import { epubChapterRequest } from '@/parsers/epub/chapterRequest';
import type { SearchBookOptions } from '@/reader/bookSearchScan';
import type { BookMetadata } from '@/types/book';
import { dispatch, getParserWorker } from './parserTransport';

export function runWorkerChapter(book: BookMetadata, chapterIndex: number) {
  const worker = getParserWorker();
  if (worker) return dispatch(worker, 'chapter', epubChapterRequest(book, chapterIndex));
  return import('@/parsers/epub/chapter').then(({ loadEpubChapter }) =>
    loadEpubChapter(book, chapterIndex)
  );
}

export function runWorkerSearch(options: SearchBookOptions) {
  const { signal, onProgress, ...payload } = options;
  const worker = getParserWorker();
  if (worker) return dispatch(worker, 'search', payload, { onSearchProgress: onProgress, signal });
  return import('@/reader/bookSearchScan').then(({ scanBook }) => scanBook(options));
}
