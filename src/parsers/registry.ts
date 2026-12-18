import type { BookFormat, BookMetadata, ZipCodepage } from '@/types/book';
import type { ZipBookEntry } from './zipArchive';

/**
 * Incremented whenever parser output schema/TOC/HTML generation changes so
 * previously cached books with an OPFS raw copy re-parse automatically on open.
 */
export const PARSER_VERSION = 5;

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
  /** When replacing a TXT, keep its old rows readable until the new stream completes. */
  stagedTextKey?: string;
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

export function inferBookFormatFromFileName(fileName: string): BookFormat | undefined {
  const lower = fileName.toLowerCase();
  if (lower.endsWith('.fb2') || lower.endsWith('.fb2.zip')) return 'fb2';
  if (lower.endsWith('.epub')) return 'epub';
  if (lower.endsWith('.txt')) return 'txt';
  if (lower.endsWith('.docx')) return 'docx';
  if (lower.endsWith('.doc')) return 'doc';
  if (lower.endsWith('.rtf')) return 'rtf';
  if (/\.djvu?$/.test(lower)) return 'djvu';
  if (lower.endsWith('.pdf')) return 'pdf';
  return undefined;
}

class ParserRegistry {
  private readonly parsers = new Map<BookFormat, BookFormatParser>();

  register(parser: BookFormatParser): void {
    this.parsers.set(parser.format, parser);
  }

  getByFormat(format: BookFormat): BookFormatParser | undefined {
    return this.parsers.get(format);
  }

  async getOrLoadByFormat(format: BookFormat): Promise<BookFormatParser | undefined> {
    const existing = this.parsers.get(format);
    if (existing) return existing;

    if (format === 'djvu') {
      const { DjvuParser } = await import('./djvuParser');
      const parser = new DjvuParser();
      this.register(parser);
      return parser;
    }
    if (format === 'docx' || format === 'doc' || format === 'rtf' || format === 'pdf') {
      const Parser =
        format === 'docx'
          ? (await import('./docxParser')).DocxParser
          : format === 'doc'
            ? (await import('./docParser')).DocParser
            : format === 'rtf'
              ? (await import('./rtfParser')).RtfParser
              : (await import('./pdfParser')).PdfParser;
      const parser = new Parser();
      this.register(parser);
      return parser;
    }
    if (format === 'fb2') {
      const { Fb2Parser } = await import('./fb2Parser');
      const parser = new Fb2Parser();
      this.register(parser);
      return parser;
    }
    if (format === 'epub') {
      const { EpubParser } = await import('./epubParser');
      const parser = new EpubParser();
      this.register(parser);
      return parser;
    }
    if (format === 'txt') {
      const { TxtParser } = await import('./txtParser');
      const parser = new TxtParser();
      this.register(parser);
      return parser;
    }
    return undefined;
  }

  findForFileName(fileName: string): BookFormatParser | undefined {
    for (const parser of this.parsers.values()) {
      if (parser.canParse(fileName)) {
        return parser;
      }
    }
    return undefined;
  }

  async findOrLoadForFileName(fileName: string): Promise<BookFormatParser | undefined> {
    const existing = this.findForFileName(fileName);
    if (existing) return existing;
    const inferred = inferBookFormatFromFileName(fileName);
    if (!inferred) return undefined;
    return this.getOrLoadByFormat(inferred);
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
