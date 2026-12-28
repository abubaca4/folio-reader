import type { SaxesTagNS } from 'saxes';
import { escapeAttr, escapeHtml } from '@/utils/xmlSanitize';
import { isDrawingName, relationshipAttribute, wordAttribute } from './docxXml';
import type { DocumentChapters } from './documentChapters';
import { bookmarkId, type DocumentNavigation } from './documentNavigation';
import type { DocumentTable } from './documentTable';
import {
  type Bookmark,
  type Paragraph,
  type ParagraphSheetStyle,
  CHAPTER_HTML,
  PARAGRAPH_CHARS,
  TITLE_CHARS,
} from './documentTypes';
import type { DocxNumbering } from './docxNumbering';
import {
  type DocxStyles,
  type DocxStyle,
  type ParagraphFormat,
  type RunFormat,
  formatText,
  readParagraphProperty,
  readRunProperty,
  resolveDocxStyle,
} from './docxStyles';
import {
  blankLineHeight,
  sheetParagraphAttributes,
  readSheetTypography,
  runProperties,
} from './docxLayout';

const WORD_2010_NS = 'http://schemas.microsoft.com/office/word/2010/wordml';
const DRAWING_NS = 'http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing';
const STRICT_DRAWING_NS = 'http://purl.oclc.org/ooxml/drawingml/wordprocessingDrawing';
const PAGE_BREAK_LINE = '<br data-docx-sheet-line />';
const PAGE_BREAK_INLINE = '<span data-docx-sheet-inline></span>';
const INLINE_BLANK_GAP = 144;
const MAX_BLANK_GAP = 15840;

export interface DocumentResources {
  styles: DocxStyles;
  numbering: DocxNumbering;
  imagePaths: Map<string, string>;
  urls: Map<string, string>;
}

export class DocumentParagraphs {
  readonly referencedAssets = new Set<string>();
  private readonly styles = new Map<string, DocxStyle>();
  private readonly fields: { instruction: string; result: boolean }[] = [];
  private readonly pendingBookmarks: Bookmark[] = [];
  private paragraph: Paragraph | undefined;
  private run: RunFormat = {};
  private runFormatting: { format: RunFormat; sheetMarkup: string } | undefined;
  private link: { bookmark?: Bookmark; url?: string } | undefined;
  private imageAlt = '';
  private breakBeforeNext = false;
  private blankGap = 0;
  private sectionIndex = 0;
  private sectionBeforeNext: number | undefined;
  private readonly unpagedSectionStarts = new Set<number>();

  constructor(
    private readonly resources: DocumentResources,
    private readonly navigation: DocumentNavigation,
    private readonly chapters: DocumentChapters,
    private readonly table: DocumentTable
  ) {}

  private style(id: string | undefined): DocxStyle | undefined {
    if (!id) return undefined;
    let style = this.styles.get(id);
    if (!style) {
      style = resolveDocxStyle(this.resources.styles.definitions, id);
      this.styles.set(id, style);
    }
    return style;
  }

  private sheetStyle(paragraph: Paragraph): ParagraphSheetStyle {
    const { defaults, defaultParagraph } = this.resources.styles;
    const style = this.style(paragraph.styleId ?? defaultParagraph);
    return (paragraph.sheetStyle ??= {
      format: { ...defaults.sheet, ...style?.sheet, ...paragraph.sheet },
      typography: { ...defaults.run, ...style?.run },
      alignment: paragraph.alignment ?? style?.alignment ?? defaults.alignment,
    });
  }

  open(
    name: string,
    parent: string | undefined,
    grandparent: string | undefined,
    tag: SaxesTagNS
  ): void {
    if (name === 'p') this.startParagraph(tag);
    if (name === 'tbl') this.flushBlankGap();
    if (name === 'bookmarkStart') this.defineBookmark(tag);
    if (name === 'type' && parent === 'sectPr') this.readSectionType(grandparent, tag);

    const paragraph = this.paragraph;
    if (paragraph && !this.readProperty(paragraph, name, parent, grandparent, tag))
      this.openInline(name, tag, paragraph);
  }

  private readProperty(
    paragraph: Paragraph,
    name: string,
    parent: string | undefined,
    grandparent: string | undefined,
    tag: SaxesTagNS
  ): boolean {
    if (!name) return false;
    if (parent === 'pPr' || (grandparent === 'pPr' && parent === 'numPr'))
      this.readParagraphFormat(paragraph, name, tag);
    else if (name === 'bottom' && parent === 'pBdr' && grandparent === 'pPr')
      readParagraphProperty(paragraph, tag);
    else if (parent === 'rPr' && grandparent === 'r') readRunProperty(this.run, tag);
    else if (parent === 'rPr' && grandparent === 'pPr')
      readSheetTypography(paragraph.markTypography, tag);
    else return false;
    return true;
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
      sheet: {},
      sheetSimple: true,
      sheetVisible: false,
      markTypography: {},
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
    const { format, sheetMarkup } = (this.runFormatting ??= this.resolveRun(paragraph));
    for (let start = 0; start < text.length;) {
      let end = Math.min(text.length, start + PARAGRAPH_CHARS);
      const last = text.charCodeAt(end - 1);
      if (end < text.length && last >= 0xd800 && last <= 0xdbff) end--;
      const part = text.slice(start, end);
      this.addInline(
        formatText(escapeHtml(part), format, sheetMarkup),
        part,
        /[^ \t\r\n]/.test(part)
      );
      start = end;
    }
  }

  private resolveRun(paragraph: Paragraph) {
    const base = this.sheetStyle(paragraph).typography;
    const character = this.style(this.run.style)?.run;
    return {
      format: { ...this.style(paragraph.styleId)?.run, ...character, ...this.run },
      sheetMarkup: runProperties({ ...character, ...this.run }, base),
    };
  }

  private linkMarkup(): string | undefined {
    if (this.link?.bookmark) return `<a data-docx-target="${this.link.bookmark.index}">`;
    if (this.link?.url)
      return `<a href="${escapeAttr(this.link.url)}" target="_blank" rel="noopener noreferrer">`;
    return undefined;
  }

  private addInline(html: string, text: string, sheetVisible = html !== PAGE_BREAK_LINE): void {
    const paragraph = this.paragraph!;
    const linkMarkup = this.linkMarkup();
    if (
      paragraph.parts.length &&
      (paragraph.charCount + text.length > PARAGRAPH_CHARS ||
        paragraph.htmlLength + html.length + (linkMarkup?.length ?? 0) > CHAPTER_HTML / 2)
    )
      this.endParagraph(true);
    if (html !== PAGE_BREAK_LINE) this.placePageBreak(paragraph);
    paragraph.sheetVisible ||= sheetVisible;
    if (html.startsWith('<br') || html.startsWith('<img')) paragraph.sheetSimple = false;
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
    } else if (name === 'tc') this.flushBlankGap();
  }

  finish(): void {
    this.flushBlankGap();
  }

  private flushBlankGap(): void {
    if (!this.blankGap) return;
    const gap = Number(this.blankGap.toFixed(3));
    const block = {
      html: `<div data-docx-gap-block aria-hidden="true" style="display:var(--docx-sheet-gap-display,none);--docx-gap:${gap}pt"></div>`,
      charCount: 0,
      bookmarks: [],
      sheetGap: true,
      sheetBreakBefore: this.breakBeforeNext,
      sheetSectionBefore: this.sectionBeforeNext,
    };
    if (this.table.inside) this.table.add(block);
    else this.chapters.addBlock(block);
    this.blankGap = 0;
    this.breakBeforeNext = false;
    this.sectionBeforeNext = undefined;
  }

  private endParagraph(continuing = false): void {
    const paragraph = this.paragraph!;
    this.closeInlineLink(paragraph);
    const style = this.style(paragraph.styleId);
    const tocTitle = paragraph.tocTitle.trim();
    if (!continuing && style?.tocLevel !== undefined && paragraph.tocAnchor && tocTitle)
      this.navigation.addContentsEntry(paragraph.tocAnchor, style.tocLevel, tocTitle);
    this.emitParagraphWithBreaks(paragraph, style, continuing);
    if (continuing) {
      paragraph.parts = [];
      paragraph.bookmarks = [];
      paragraph.charCount = 0;
      paragraph.htmlLength = 0;
      paragraph.continuation = true;
      paragraph.hasContent = false;
      paragraph.pendingPageBreak = undefined;
      paragraph.inlineBreakBefore = undefined;
      paragraph.sheetVisible = false;
      paragraph.sheetSimple = true;
    }
  }

  private emitParagraphWithBreaks(
    paragraph: Paragraph,
    style: ParagraphFormat | undefined,
    continuing: boolean
  ): void {
    const localBreak =
      paragraph.inlineBreakBefore === true ||
      (!paragraph.continuation && (paragraph.pageBreakBefore ?? style?.pageBreakBefore) === true);
    const trailingBreak = paragraph.pendingPageBreak !== undefined;
    if (localBreak || this.needsGapBlock(paragraph)) this.flushBlankGap();
    const heading = this.readHeading(paragraph, style);
    const sheetBreakBefore = this.breakBeforeNext || localBreak;
    this.emitParagraphOrGap(paragraph, style, heading, sheetBreakBefore);
    if (paragraph.hasContent) this.sectionBeforeNext = undefined;
    // The properties for the new section occur at its end, after this marker is emitted.
    this.breakBeforeNext = (sheetBreakBefore && !paragraph.hasContent) || trailingBreak;
    if (!continuing && paragraph.endsSection) {
      this.flushBlankGap();
      this.sectionBeforeNext = ++this.sectionIndex;
    }
  }

  private needsGapBlock(paragraph: Paragraph): boolean {
    return (
      Boolean(paragraph.parts.length || paragraph.bookmarks.length) &&
      (this.blankGap > INLINE_BLANK_GAP || !paragraph.hasContent)
    );
  }

  private emitParagraphOrGap(
    paragraph: Paragraph,
    style: ParagraphFormat | undefined,
    heading: number | undefined,
    sheetBreakBefore: boolean
  ): void {
    if (paragraph.parts.length || paragraph.bookmarks.length) {
      this.emitParagraph(paragraph, style, heading, paragraph.hasContent && sheetBreakBefore);
      if (paragraph.pendingPageBreak === undefined || paragraph.hasContent) this.blankGap = 0;
    } else if (!paragraph.endsSection) {
      const { format, typography } = this.sheetStyle(paragraph);
      const line = blankLineHeight(format, paragraph.markTypography.size ?? typography.size);
      this.blankGap = Math.min(MAX_BLANK_GAP, this.blankGap + line);
    }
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
    const explicitAlignment = paragraph.alignment ?? style?.alignment;
    const sheetStyle = this.sheetStyle(paragraph);
    if (heading === undefined && !paragraph.continuation && numId && numId !== '0') {
      const depth = paragraph.numLevel ?? style?.numLevel ?? 0;
      const listIndent = this.resources.numbering.sheetIndent(numId, depth);
      const list = this.resources.numbering.wrap(
        numId,
        depth,
        content,
        sheetParagraphAttributes(paragraph, sheetStyle, this.blankGap, { listIndent })
      );
      if (list) return list;
    }
    const tag = heading === undefined ? 'p' : `h${Math.min(heading + 1, 6)}`;
    const attributes = sheetParagraphAttributes(paragraph, sheetStyle, this.blankGap, {
      explicitAlignment,
      canMarkShort: tag === 'p',
    });
    return `<${tag}${attributes}>${content}</${tag}>`;
  }
}
