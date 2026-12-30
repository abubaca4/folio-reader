import type { BookFormat } from '@/types/book';
import type { BookFormatParser } from './contracts';

export const loaders = {
  fb2: async () => new (await import('../fb2/fb2Parser')).Fb2Parser(),
  fb3: async () => new (await import('../fb3/fb3Parser')).Fb3Parser(),
  epub: async () => new (await import('../epub/epubParser')).EpubParser(),
  txt: async () => new (await import('../txt/txtParser')).TxtParser(),
  md: async () => new (await import('../markdown/markdownParser')).MarkdownParser(),
  docx: async () => new (await import('../docx/docxParser')).DocxParser(),
  doc: async () => new (await import('../legacyWord/doc/docParser')).DocParser(),
  rtf: async () => new (await import('../legacyWord/rtf/rtfParser')).RtfParser(),
  pdf: async () => new (await import('../fixedPage/pdfParser')).PdfParser(),
  djvu: async () => new (await import('../fixedPage/djvuParser')).DjvuParser(),
} satisfies { [K in BookFormat]: () => Promise<BookFormatParser & { format: K }> };
