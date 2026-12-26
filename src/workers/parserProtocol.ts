import type { ExtractedCloudBookMetadata, HeaderInfo } from '@/parsers/metadata/catalogMetadata';
import type { EpubChapterRequest } from '@/parsers/epub/chapterRequest';
import type { IngestRequest } from '@/parsers/import/ingestRequest';
import type { IngestResult, ParseProgress } from '@/parsers/core/contracts';
import type { SearchBookOptions } from '@/reader/bookSearchScan';
import type { BookMetadata, BookStateRecord, ChapterRecord, ZipCodepage } from '@/types/book';
import type { SearchMatch } from '@/types/reader';

export interface ParserJobs {
  translateAnchors: {
    payload: { book: BookMetadata; state: BookStateRecord };
    result: BookStateRecord;
  };
  cover: {
    payload: { file: Blob; fileName: string; zipCodepage: ZipCodepage };
    result: Blob | null;
  };
  catalog: {
    payload: { info: HeaderInfo } & ({ port: MessagePort } | { blob: Blob });
    result: ExtractedCloudBookMetadata;
  };
  ingest: { payload: Omit<IngestRequest, 'onProgress' | 'signal'>; result: IngestResult };
  chapter: { payload: EpubChapterRequest; result: ChapterRecord };
  search: { payload: Omit<SearchBookOptions, 'signal' | 'onProgress'>; result: SearchMatch[] };
}
export type ParserRequest<K extends keyof ParserJobs> = {
  id: string;
  type: K;
  payload: ParserJobs[K]['payload'];
};
export type WorkerInboundMessage =
  | { [K in keyof ParserJobs]: ParserRequest<K> }[keyof ParserJobs]
  | { id: string; type: 'cancel-search' | 'cancel-ingest' };
export type WorkerOutboundMessage<K extends keyof ParserJobs = keyof ParserJobs> =
  | { id: string; type: 'progress'; progress: ParseProgress }
  | { id: string; type: 'search-progress'; done: number; total: number }
  | { id: string; type: 'result'; result: ParserJobs[K]['result'] }
  | { id: string; type: 'error'; message: string; name?: string; unsupportedFormat?: string };
