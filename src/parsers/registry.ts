import type { BookFormat } from '@/types/book';
import type { BookFormatParser } from './core/contracts';
export type * from './core/contracts';
export { PARSER_VERSION } from './core/version';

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
