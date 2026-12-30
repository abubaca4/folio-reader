import type { SaxesTagNS } from 'saxes';
import type { ChapterRecord, TocItem } from '@/types/book';
import { createDocxXmlParser, isWordName } from './docxXml';
import { DocxPageLayout } from './docxLayout';
import { DocumentChapters } from './documentChapters';
import { DocumentNavigation } from './documentNavigation';
import { DocumentParagraphs } from './documentParagraphs';
import type { DocumentResources } from './docxResources';
import { DocumentTable } from './documentTable';

const SKIPPED_WORD_ELEMENTS = new Set(['del', 'moveFrom', 'txbxContent']);

export class DocxDocument {
  readonly parser = createDocxXmlParser();
  readonly chapters: DocumentChapters;
  readonly navigation = new DocumentNavigation();
  readonly pageLayout = new DocxPageLayout();
  private readonly paragraphs: DocumentParagraphs;
  private readonly table: DocumentTable;
  private readonly stack: string[] = [];
  private bodyDepth = 0;
  private skippedDepth = 0;
  private foundBody = false;

  constructor(
    resources: DocumentResources,
    emit: (chapter: Omit<ChapterRecord, 'pathHash'>) => void
  ) {
    this.chapters = new DocumentChapters(emit);
    this.table = new DocumentTable((block) => this.chapters.addBlock(block));
    this.paragraphs = new DocumentParagraphs(resources, this.navigation, this.chapters, this.table);
    this.parser.on('opentag', (tag) => this.open(tag));
    this.parser.on('text', (text) => this.text(text));
    this.parser.on('cdata', (text) => this.text(text));
    this.parser.on('closetag', () => this.close());
  }

  get referencedAssets(): ReadonlySet<string> {
    return this.paragraphs.images.referencedAssets;
  }

  resolveChapterMarkup(html: string): string {
    return this.navigation.resolveLinks(this.paragraphs.resolveSectionBreaks(html));
  }

  private open(tag: SaxesTagNS): void {
    const parent = this.stack.at(-1);
    const grandparent = this.stack.at(-2);
    const name = isWordName(tag.uri) ? tag.local : '';
    this.stack.push(name);
    const depth = this.stack.length;
    if (name === 'body' && parent === 'document') {
      this.bodyDepth = depth;
      this.foundBody = true;
    }
    if (!this.bodyDepth || this.skippedDepth) return;
    if (SKIPPED_WORD_ELEMENTS.has(name)) {
      this.skippedDepth = depth;
      return;
    }
    if (name === 'sectPr' && (parent === 'body' || (parent === 'pPr' && grandparent === 'p')))
      this.pageLayout.startSection();
    else if (name && parent === 'sectPr') this.pageLayout.read(tag);
    this.paragraphs.open(name, parent, grandparent, tag);
    this.table.open(name, parent, tag);
  }

  private text(text: string): void {
    if (!this.skippedDepth) this.paragraphs.text(this.stack.at(-1), text);
  }

  private close(): void {
    const depth = this.stack.length;
    const name = this.stack.pop()!;
    if (!this.bodyDepth) return;
    if (depth === this.bodyDepth) this.bodyDepth = 0;
    if (this.skippedDepth) {
      if (depth === this.skippedDepth) this.skippedDepth = 0;
      return;
    }
    this.paragraphs.close(name);
    this.table.close(name);
    if (name === 'sectPr') this.pageLayout.endSection();
  }

  finish(): TocItem[] {
    if (!this.foundBody) throw new Error('DOCX document body is missing');
    this.paragraphs.finish();
    this.chapters.finish();
    return this.navigation.finish();
  }
}
