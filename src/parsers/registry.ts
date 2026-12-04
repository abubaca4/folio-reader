import type { BookFormat, BookMetadata, ZipCodepage } from '@/types/book';
import type { ZipBookEntry } from './zipArchive';

/**
 * Incremented whenever parser output schema/TOC/HTML generation changes so
 * previously cached books with an OPFS raw copy re-parse automatically on open.
 */
export const PARSER_VERSION = 3;

export interface ParseProgress {
  stage: 'reading' | 'parsing' | 'saving';
  percent: number;
}

export interface ParseContext {
  blob: Blob;
  pathHash: string;
  relativePath: string;
  fileName: string;
  fileSize: number;
  opfsKey?: string;
  archiveInnerPath?: string;
  zipCodepage?: ZipCodepage;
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
}

class ParserRegistry {
  private readonly parsers = new Map<BookFormat, BookFormatParser>();

  register(parser: BookFormatParser): void {
    this.parsers.set(parser.format, parser);
  }

  getByFormat(format: BookFormat): BookFormatParser | undefined {
    return this.parsers.get(format);
  }

  findForFileName(fileName: string): BookFormatParser | undefined {
    for (const parser of this.parsers.values()) {
      if (parser.canParse(fileName)) {
        return parser;
      }
    }
    return undefined;
  }

  listSupportedExtensions(): string[] {
    const exts: string[] = [];
    for (const parser of this.parsers.values()) {
      exts.push(...parser.extensions);
    }
    return exts;
  }
}

export const parserRegistry = new ParserRegistry();
