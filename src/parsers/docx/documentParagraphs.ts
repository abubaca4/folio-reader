import type { SaxesTagNS } from 'saxes';
import { escapeAttr, escapeHtml } from '@/utils/xmlSanitize';
import { isDrawingName, relationshipAttribute, wordAttribute } from './docxXml';
import type { DocumentChapters } from './documentChapters';
import { bookmarkId, type DocumentNavigation } from './documentNavigation';
import type { DocumentTable } from './documentTable';
import { type Bookmark, CHAPTER_HTML, PARAGRAPH_CHARS, TITLE_CHARS } from './documentTypes';
import type { DocxNumbering } from './docxNumbering';
import {
  type ParagraphFormat,
  type RunFormat,
  readParagraphProperty,
  readRunProperty,
  resolveDocxStyle,
} from './docxStyles';

const WORD_2010_NS = 'http://schemas.microsoft.com/office/word/2010/wordml';
const DRAWING_NS = 'http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing';
const STRICT_DRAWING_NS = 'http://purl.oclc.org/ooxml/drawingml/wordprocessingDrawing';
const PAGE_BREAK_LINE = '<br data-docx-sheet-line />';
const PAGE_BREAK_INLINE = '<span data-docx-sheet-inline></span>';

interface Paragraph extends ParagraphFormat {
  id?: string;
  styleId?: string;
  bookmarks: Bookmark[];
  parts: string[];
  charCount: number;
  htmlLength: number;
  linkMarkup?: string;
  continuation: boolean;
  title: string;
  tocTitle: string;
  tocAnchor?: Bookmark;
  tocTitleEnded: boolean;
  hasContent: boolean;
  pendingPageBreak?: number;
  inlineBreakBefore?: boolean;
  endsSection?: boolean;
}

function formatText(html: string, format: RunFormat): string {
  if (format.vertical === 'sub' || format.vertical === 'sup')
    html = `<${format.vertical}>${html}</${format.vertical}>`;
  if (format.bold) html = `<strong>${html}</strong>`;
  if (format.italic) html = `<em>${html}</em>`;
  if (format.underline) html = `<u>${html}</u>`;
  if (format.strike) html = `<s>${html}</s>`;
  return html;
}

export interface DocumentResources {
  styles: Parameters<typeof resolveDocxStyle>[0];
  numbering: DocxNumbering;
  imagePaths: Map<string, string>;
  urls: Map<string, string>;
}

export class DocumentParagraphs {
  readonly referencedAssets = new Set<string>();
  private readonly styles = new Map<string, ReturnType<typeof resolveDocxStyle>>();
  private readonly fields: { instruction: string; result: boolean }[] = [];
  private readonly pendingBookmarks: Bookmark[] = [];
  private paragraph: Paragraph | undefined;
  private run: RunFormat = {};
  private runFormatting: RunFormat | undefined;
  private link: { bookmark?: Bookmark; url?: string } | undefined;
  private imageAlt = '';
  private breakBeforeNext = false;
  private sectionIndex = 0;
  private sectionBeforeNext: number | undefined;
  private readonly unpagedSectionStarts = new Set<number>();

  constructor(
    private readonly resources: DocumentResources,
    private readonly navigation: DocumentNavigation,
    private readonly chapters: DocumentChapters,
    private readonly table: DocumentTable
  ) {}

  private style(id: string | undefined): ReturnType<typeof resolveDocxStyle> | undefined {
    if (!id) return undefined;
    let style = this.styles.get(id);
    if (!style) {
      style = resolveDocxStyle(this.resources.styles, id);
      this.styles.set(id, style);
    }
    return style;
  }

  open(
    name: string,
    parent: string | undefined,
    grandparent: string | undefined,
    tag: SaxesTagNS
  ): void {
    if (name === 'p') this.startParagraph(tag);
    if (name === 'bookmarkStart') this.defineBookmark(tag);
    if (name === 'type' && parent === 'sectPr') this.readSectionType(grandparent, tag);

    const paragraph = this.paragraph;
    if (!paragraph) return;
    if (name && (parent === 'pPr' || (parent === 'numPr' && grandparent === 'pPr'))) {
      this.readParagraphFormat(paragraph, name, tag);
    } else if (name && parent === 'rPr' && grandparent === 'r') {
      readRunProperty(this.run, tag);
    } else {
      this.openInline(name, tag, paragraph);
    }
  }

  private readSectionType(parent: string | undefined, tag: SaxesTagNS): void {
    if (parent !== 'body' && (parent !== 'pPr' || !this.paragraph?.endsSection)) return;
    const type = wordAttribute(tag, 'val');
    if (type === 'continuous' || type === 'nextColumn')
      this.unpagedSectionStarts.add(this.sectionIndex);
  }

  resolveSectionBreaks(html: string): string {
    return html.replace(/ data-docx-section="(\d+)"/g, (_, section: string) =>
      this.unpagedSectionStarts.has(Number(section)) ? '' : ' data-docx-sheet-before'
    );
  }

  private readParagraphFormat(paragraph: Paragraph, name: string, tag: SaxesTagNS): void {
    readParagraphProperty(paragraph, tag);
    if (name === 'pStyle') paragraph.styleId = wordAttribute(tag, 'val');
    if (name === 'sectPr') paragraph.endsSection = true;
  }

  private startParagraph(tag: SaxesTagNS): void {
    const id = Object.values(tag.attributes).find(
      (attribute) => attribute.uri === WORD_2010_NS && attribute.local === 'paraId'
    )?.value;
    this.paragraph = {
      id,
      parts: [],
      bookmarks: this.pendingBookmarks.splice(0),
      title: '',
      tocTitle: '',
      charCount: 0,
      htmlLength: 0,
      continuation: false,
      tocTitleEnded: false,
      hasContent: false,
    };
  }

  private defineBookmark(tag: SaxesTagNS): void {
    const name = wordAttribute(tag, 'name');
    if (!name || name === '_GoBack') return;
    const bookmark = this.navigation.getBookmark(name);
    if (bookmark.defined) return;
    bookmark.defined = true;
    (this.paragraph?.bookmarks ?? this.pendingBookmarks).push(bookmark);
  }

  private openInline(name: string, tag: SaxesTagNS, paragraph: Paragraph): void {
    switch (name) {
      case 'r':
        this.run = {};
        this.runFormatting = undefined;
        break;
      case 'hyperlink':
        this.startLink(tag, paragraph);
        break;
      case 'tab':
      case 'ptab':
        if (this.link?.bookmark) paragraph.tocTitleEnded = true;
        this.addInline('<span style="white-space:pre">&#9;</span>', '\t');
        break;
      case 'br':
        this.addInline(wordAttribute(tag, 'type') === 'page' ? PAGE_BREAK_LINE : '<br />', '\n');
        break;
      case 'cr':
        this.addInline('<br />', '\n');
        break;
      case 'noBreakHyphen':
        this.addInline('\u2011', '\u2011');
        break;
      case 'softHyphen':
        this.addInline('\u00ad', '\u00ad');
        break;
      case 'fldChar':
        this.updateField(tag);
        break;
      default:
        this.openImage(name, tag);
    }
  }

  private startLink(tag: SaxesTagNS, paragraph: Paragraph): void {
    const id = relationshipAttribute(tag, 'id');
    const anchor = wordAttribute(tag, 'anchor');
    if (id) {
      const url = this.resources.urls.get(id);
      if (url) this.link = { url };
    } else if (anchor) {
      const bookmark = this.navigation.getBookmark(anchor);
      this.link = { bookmark };
      paragraph.tocAnchor ??= bookmark;
    }
  }

  private updateField(tag: SaxesTagNS): void {
    const type = wordAttribute(tag, 'fldCharType');
    if (type === 'begin') this.fields.push({ instruction: '', result: false });
    else if (type === 'end') this.fields.pop();
    else if (type === 'separate' && this.fields.length) this.fields.at(-1)!.result = true;
  }

  private openImage(name: string, tag: SaxesTagNS): void {
    if (name === 'drawing' || name === 'pict') {
      this.imageAlt = '';
    } else if (tag.local === 'docPr' && (tag.uri === DRAWING_NS || tag.uri === STRICT_DRAWING_NS)) {
      this.imageAlt = tag.attributes.descr?.value || tag.attributes.title?.value || '';
    } else if (
      (tag.local === 'blip' && isDrawingName(tag.uri)) ||
      (tag.local === 'imagedata' && tag.uri === 'urn:schemas-microsoft-com:vml')
    ) {
      this.addImage(relationshipAttribute(tag, tag.local === 'blip' ? 'embed' : 'id'));
    }
  }

  private addImage(id: string | undefined): void {
    const asset = id && this.resources.imagePaths.get(id);
    if (!asset) return;
    this.referencedAssets.add(asset);
    this.addInline(
      `<img data-asset="${escapeAttr(asset)}" alt="${escapeAttr(this.imageAlt)}" class="folio-book-image" />`,
      ''
    );
  }

  text(name: string | undefined, text: string): void {
    const paragraph = this.paragraph;
    if (!paragraph) return;
    if (name === 'instrText') {
      const field = this.fields.at(-1);
      if (field && field.instruction.length < TITLE_CHARS)
        field.instruction += text.slice(0, TITLE_CHARS);
      return;
    }
    if (name !== 't') return;
    const visible = this.fields.every((field) => field.result);
    if (!visible) return;
    this.runFormatting ??= {
      ...this.style(paragraph.styleId)?.run,
      ...this.style(this.run.style)?.run,
      ...this.run,
    };
    for (let start = 0; start < text.length;) {
      let end = Math.min(text.length, start + PARAGRAPH_CHARS);
      const last = text.charCodeAt(end - 1);
      if (end < text.length && last >= 0xd800 && last <= 0xdbff) end--;
      const part = text.slice(start, end);
      this.addInline(formatText(escapeHtml(part), this.runFormatting), part);
      start = end;
    }
  }

  private linkMarkup(): string | undefined {
    if (this.link?.bookmark) return `<a data-docx-target="${this.link.bookmark.index}">`;
    if (this.link?.url)
      return `<a href="${escapeAttr(this.link.url)}" target="_blank" rel="noopener noreferrer">`;
    return undefined;
  }

  private addInline(html: string, text: string): void {
    const paragraph = this.paragraph!;
    const linkMarkup = this.linkMarkup();
    if (
      paragraph.parts.length &&
      (paragraph.charCount + text.length > PARAGRAPH_CHARS ||
        paragraph.htmlLength + html.length + (linkMarkup?.length ?? 0) > CHAPTER_HTML / 2)
    )
      this.endParagraph(true);
    if (html !== PAGE_BREAK_LINE) this.placePageBreak(paragraph);
    if (linkMarkup !== paragraph.linkMarkup) {
      this.closeInlineLink(paragraph);
      if (linkMarkup) {
        paragraph.parts.push(linkMarkup);
        paragraph.htmlLength += linkMarkup.length;
        paragraph.linkMarkup = linkMarkup;
      }
    }
    if (html === PAGE_BREAK_LINE) paragraph.pendingPageBreak = paragraph.parts.length;
    paragraph.parts.push(html);
    paragraph.charCount += text.length;
    paragraph.htmlLength += html.length;
    this.accumulateTitles(paragraph, text);
  }

  private placePageBreak(paragraph: Paragraph): void {
    if (paragraph.pendingPageBreak !== undefined) {
      if (paragraph.hasContent) {
        paragraph.parts[paragraph.pendingPageBreak] += PAGE_BREAK_INLINE;
        paragraph.htmlLength += PAGE_BREAK_INLINE.length;
      } else {
        paragraph.inlineBreakBefore = true;
      }
      paragraph.pendingPageBreak = undefined;
    }
    paragraph.hasContent = true;
  }

  private accumulateTitles(paragraph: Paragraph, text: string): void {
    if (paragraph.title.length < TITLE_CHARS)
      paragraph.title += text.slice(0, TITLE_CHARS - paragraph.title.length);
    if (
      this.link?.bookmark === paragraph.tocAnchor &&
      this.link?.bookmark &&
      !paragraph.tocTitleEnded &&
      paragraph.tocTitle.length < TITLE_CHARS &&
      !this.fields.some((field) => /^\s*PAGEREF\b/i.test(field.instruction))
    ) {
      paragraph.tocTitle += text.slice(0, TITLE_CHARS - paragraph.tocTitle.length);
    }
  }

  private closeInlineLink(paragraph: Paragraph): void {
    if (!paragraph.linkMarkup) return;
    paragraph.parts.push('</a>');
    paragraph.htmlLength += 4;
    paragraph.linkMarkup = undefined;
  }

  close(name: string): void {
    if (name === 'p' && this.paragraph) {
      this.endParagraph();
      this.paragraph = undefined;
    } else if (name === 'hyperlink') {
      if (this.paragraph) this.closeInlineLink(this.paragraph);
      this.link = undefined;
    }
  }

  private endParagraph(continuing = false): void {
    const paragraph = this.paragraph!;
    this.closeInlineLink(paragraph);
    const style = this.style(paragraph.styleId);
    const heading = this.readHeading(paragraph, style);
    const tocTitle = paragraph.tocTitle.trim();
    if (!continuing && style?.tocLevel !== undefined && paragraph.tocAnchor && tocTitle)
      this.navigation.addContentsEntry(paragraph.tocAnchor, style.tocLevel, tocTitle);
    this.emitParagraphWithBreaks(paragraph, style, heading, continuing);
    if (continuing) {
      paragraph.parts = [];
      paragraph.bookmarks = [];
      paragraph.charCount = 0;
      paragraph.htmlLength = 0;
      paragraph.continuation = true;
      paragraph.hasContent = false;
      paragraph.pendingPageBreak = undefined;
      paragraph.inlineBreakBefore = undefined;
    }
  }

  private emitParagraphWithBreaks(
    paragraph: Paragraph,
    style: ParagraphFormat | undefined,
    heading: number | undefined,
    continuing: boolean
  ): void {
    const sheetBreakBefore =
      this.breakBeforeNext ||
      paragraph.inlineBreakBefore === true ||
      (!paragraph.continuation && (paragraph.pageBreakBefore ?? style?.pageBreakBefore) === true);
    const trailingBreak = paragraph.pendingPageBreak !== undefined;
    if (paragraph.parts.length || paragraph.bookmarks.length)
      this.emitParagraph(paragraph, style, heading, paragraph.hasContent && sheetBreakBefore);
    if (paragraph.hasContent) this.sectionBeforeNext = undefined;
    // The properties for the new section occur at its end, after this marker is emitted.
    if (!continuing && paragraph.endsSection) this.sectionBeforeNext = ++this.sectionIndex;
    this.breakBeforeNext = (sheetBreakBefore && !paragraph.hasContent) || trailingBreak;
  }

  private readHeading(
    paragraph: Paragraph,
    style: ParagraphFormat | undefined
  ): number | undefined {
    const outline = paragraph.outline ?? style?.outline;
    const title = paragraph.title.trim();
    if (
      paragraph.continuation ||
      this.table.inside ||
      style?.tocLevel !== undefined ||
      outline === undefined ||
      outline >= 9 ||
      !title
    )
      return undefined;
    const chapterIndex = this.chapters.startHeading(title, paragraph.id);
    this.navigation.addHeading(outline, title, chapterIndex);
    return outline;
  }

  private emitParagraph(
    paragraph: Paragraph,
    style: ParagraphFormat | undefined,
    heading: number | undefined,
    sheetBreakBefore: boolean
  ): void {
    const bookmarkHtml = paragraph.bookmarks
      .map((bookmark) => `<span id="${bookmarkId(bookmark)}"></span>`)
      .join('');
    const content = bookmarkHtml + paragraph.parts.join('');
    const html = this.renderParagraph(paragraph, style, heading, content);
    const block = {
      html,
      charCount: paragraph.charCount,
      bookmarks: paragraph.bookmarks,
      sheetBreakBefore,
      sheetBreakOnly: !paragraph.hasContent && paragraph.pendingPageBreak !== undefined,
      sheetSectionBefore: paragraph.hasContent ? this.sectionBeforeNext : undefined,
    };
    if (this.table.inside) this.table.add(block);
    else this.chapters.addBlock(block);
  }

  private renderParagraph(
    paragraph: Paragraph,
    style: ParagraphFormat | undefined,
    heading: number | undefined,
    content: string
  ): string {
    const numId = paragraph.numId ?? style?.numId;
    if (heading === undefined && !paragraph.continuation && numId && numId !== '0') {
      const list = this.resources.numbering.wrap(
        numId,
        paragraph.numLevel ?? style?.numLevel ?? 0,
        content
      );
      if (list) return list;
    }
    const alignment = paragraph.alignment ?? style?.alignment;
    const tag = heading === undefined ? 'p' : `h${Math.min(heading + 1, 6)}`;
    return `<${tag}${alignment ? ` style="text-align:${alignment}"` : ''}>${content}</${tag}>`;
  }
}
