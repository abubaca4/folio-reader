import type { BookFormat, BookMetadata, ZipCodepage } from '@/types/book';
import type { ZipBookEntry } from '../archive/zipArchive';

export interface ParseProgress {
  stage: 'reading' | 'parsing' | 'saving';
  percent: number;
}

export interface ParseContext {
  blob: Blob;
  cachedWithoutReading?: boolean;
  pathHash: string;
  relativePath: string;
  fileName: string;
  fileSize: number;
  opfsKey?: string;
  archiveInnerPath?: string;
  archiveDisplayPath?: string;
  zipCodepage?: ZipCodepage;
  pdfPassword?: string;
  /** Interactive encrypted-PDF prompt; resolves null when the user cancels. */
  requestPdfPassword?: (
    incorrect: boolean,
    fileName: string,
    pathHash: string
  ) => Promise<string | null>;
  textEncoding?: string;
  textEncodingUpdatedAt?: number;
  textEncodingFingerprint?: string;
  contentHash?: string;
  onProgress?: (progress: ParseProgress) => void;
}

export type IngestResult =
  | {
      kind: 'book';
      metadata: BookMetadata;
    }
  | {
      kind: 'archive-directory';
      opfsKey: string;
      archivePath: string;
      archiveName: string;
      entries: ZipBookEntry[];
    };

export interface BookFormatParser {
  readonly format: BookFormat;
  readonly extensions: readonly string[];
  canParse(fileName: string): boolean;
  ingest(ctx: ParseContext): Promise<BookMetadata>;
  /** Writes derived records to the supplied stage and returns the metadata candidate. */
  parse(ctx: ParseContext, signal?: AbortSignal): Promise<BookMetadata>;
}
