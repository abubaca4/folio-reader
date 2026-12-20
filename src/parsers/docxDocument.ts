import type { SaxesTagNS } from 'saxes';
import type { ChapterRecord, TocItem } from '@/types/book';
import { escapeAttr, escapeHtml } from '@/utils/xmlSanitize';
import type { DocxNumbering } from './docxNumbering';
import {
  createDocxXmlParser,
  isDrawingName,
  isWordName,
  relationshipAttribute,
  wordAttribute,
} from './packages/docxPackage';
import {
  type ParagraphFormat,
  type RunFormat,
  readParagraphProperty,
  readRunProperty,
  resolveDocxStyle,
} from './docxStyles';

const CHAPTER_CHARS = 40 * 1024;
const CHAPTER_HTML = 256 * 1024;
const CHAPTER_BLOCKS = 250;
const PARAGRAPH_CHARS = 16 * 1024;
const TITLE_CHARS = 512;
const WORD_2010_NS = 'http://schemas.microsoft.com/office/word/2010/wordml';
const DRAWING_NS = 'http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing';
const STRICT_DRAWING_NS = 'http://purl.oclc.org/ooxml/drawingml/wordprocessingDrawing';

interface Bookmark {
  index: number;
  defined?: boolean;
  chapterIndex?: number;
}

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
}

interface Block {
  html: string;
  charCount: number;
  bookmarks: Bookmark[];
}

interface TocEntry {
  level: number;
  item: TocItem;
}

function bookmarkId(bookmark: Bookmark): string {
  return `docx-bookmark-${bookmark.index}`;
}

function buildToc(entries: TocEntry[]): TocItem[] {
  const roots: TocItem[] = [];
  const parents: TocEntry[] = [];
  for (const entry of entries) {
    while (parents.length && parents.at(-1)!.level >= entry.level) parents.pop();
    const parent = parents.at(-1);
    (parent?.item.children ?? roots).push(entry.item);
    parents.push(entry);
  }
  return roots;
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

export class DocxDocument {
  readonly parser = createDocxXmlParser();
  readonly chapterIds: string[] = [];
  readonly chapterWeights: number[] = [];
  readonly linkedChapters: number[] = [];
  readonly referencedAssets = new Set<string>();
  totalChars = 0;
  private readonly bookmarks = new Map<string, Bookmark>();
  private readonly bookmarkLookup: Bookmark[] = [];
  private readonly headingEntries: TocEntry[] = [];
  private readonly fieldTocEntries: { bookmark: Bookmark; level: number; title: string }[] = [];
  private readonly styles = new Map<string, ReturnType<typeof resolveDocxStyle>>();
  private readonly usedChapterIds = new Set<string>();
  private readonly stack: string[] = [];
  private readonly fields: { instruction: string; result: boolean }[] = [];
  private readonly pendingBookmarks: Bookmark[] = [];
  private paragraph: Paragraph | undefined;
  private run: RunFormat = {};
  private runFormatting: RunFormat | undefined;
  private link: { bookmark?: Bookmark; url?: string } | undefined;
  private chapterParts: string[] = [];
  private chapterTitle = '';
  private chapterId: string | undefined;
  private chapterChars = 0;
  private chapterHtmlLength = 0;
  private tableParts: string[] = [];
  private tableBookmarks: Bookmark[] = [];
  private tableDepth = 0;
  private readonly tableFrames: { opening: string; closing: string }[] = [];
  private tableLength = 0;
  private tableChars = 0;
  private readonly rowHeaders: boolean[] = [];
  private readonly cells: { tag: 'td' | 'th'; openingIndex: number }[] = [];
  private bodyDepth = 0;
  private skippedDepth = 0;
  private imageAlt = '';
  private foundBody = false;

  constructor(
    private readonly pathHash: string,
    private readonly rawStyles: Parameters<typeof resolveDocxStyle>[0],
    private readonly numbering: DocxNumbering,
    private readonly imagePaths: Map<string, string>,
    private readonly urls: Map<string, string>,
    private readonly emit: (chapter: ChapterRecord) => void
  ) {
    this.parser.on('opentag', (tag) => this.open(tag));
    this.parser.on('text', (text) => this.text(text));
    this.parser.on('cdata', (text) => this.text(text));
    this.parser.on('closetag', () => this.close());
  }

  private style(id: string | undefined): ReturnType<typeof resolveDocxStyle> | undefined {
    if (!id) return undefined;
    let style = this.styles.get(id);
    if (!style) {
      style = resolveDocxStyle(this.rawStyles, id);
      this.styles.set(id, style);
    }
    return style;
  }

  private getBookmark(name: string): Bookmark {
    let bookmark = this.bookmarks.get(name);
    if (!bookmark) {
      bookmark = { index: this.bookmarkLookup.length };
      this.bookmarks.set(name, bookmark);
      this.bookmarkLookup.push(bookmark);
    }
    return bookmark;
  }

  private open(tag: SaxesTagNS): void {
    const parent = this.stack.at(-1);
    const name = isWordName(tag.uri) ? tag.local : '';
    this.stack.push(name);
    const depth = this.stack.length;
    if (name === 'body' && parent === 'document') {
      this.bodyDepth = depth;
      this.foundBody = true;
    }
    if (!this.bodyDepth || this.skippedDepth) return;
    if (name === 'del' || name === 'moveFrom' || name === 'txbxContent') {
      this.skippedDepth = depth;
      return;
    }

    if (name === 'p') {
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
      };
    } else if (
      name === 'tbl' ||
      name === 'tr' ||
      name === 'tc' ||
      (parent === 'tcPr' && name === 'gridSpan') ||
      (parent === 'trPr' && name === 'tblHeader')
    ) {
      this.openTable(name, tag);
    }
    if (name === 'bookmarkStart') {
      const bookmarkName = wordAttribute(tag, 'name');
      if (bookmarkName && bookmarkName !== '_GoBack') {
        const bookmark = this.getBookmark(bookmarkName);
        if (!bookmark.defined) {
          bookmark.defined = true;
          (this.paragraph?.bookmarks ?? this.pendingBookmarks).push(bookmark);
        }
      }
    }
    if (!this.paragraph) return;

    if ((parent === 'pPr' || (parent === 'numPr' && this.stack.at(-3) === 'pPr')) && name) {
      readParagraphProperty(this.paragraph, tag);
      if (name === 'pStyle') this.paragraph.styleId = wordAttribute(tag, 'val');
    } else if (parent === 'rPr' && this.stack.at(-3) === 'r' && name) {
      readRunProperty(this.run, tag);
    } else if (name === 'r') {
      this.run = {};
      this.runFormatting = undefined;
    } else if (name === 'hyperlink') {
      const id = relationshipAttribute(tag, 'id');
      const anchor = wordAttribute(tag, 'anchor');
      if (id) {
        const url = this.urls.get(id);
        if (url) this.link = { url };
      } else if (anchor) {
        const bookmark = this.getBookmark(anchor);
        this.link = { bookmark };
        this.paragraph.tocAnchor ??= bookmark;
      }
    } else if (name === 'tab' || name === 'ptab') {
      if (this.link?.bookmark) this.paragraph.tocTitleEnded = true;
      this.addInline('<span style="white-space:pre">&#9;</span>', '\t');
    } else if (name === 'br' || name === 'cr') {
      this.addInline('<br />', '\n');
    } else if (name === 'noBreakHyphen' || name === 'softHyphen') {
      const text = name === 'noBreakHyphen' ? '\u2011' : '\u00ad';
      this.addInline(text, text);
    } else if (name === 'fldChar') {
      const type = wordAttribute(tag, 'fldCharType');
      if (type === 'begin') this.fields.push({ instruction: '', result: false });
      else if (type === 'end') this.fields.pop();
      else if (type === 'separate' && this.fields.length) this.fields.at(-1)!.result = true;
    } else if (name === 'drawing' || name === 'pict') {
      this.imageAlt = '';
    } else if (tag.local === 'docPr' && (tag.uri === DRAWING_NS || tag.uri === STRICT_DRAWING_NS)) {
      this.imageAlt = tag.attributes.descr?.value || tag.attributes.title?.value || '';
    } else if (
      (tag.local === 'blip' && isDrawingName(tag.uri)) ||
      (tag.local === 'imagedata' && tag.uri === 'urn:schemas-microsoft-com:vml')
    ) {
      const id = relationshipAttribute(tag, tag.local === 'blip' ? 'embed' : 'id');
      const asset = id && this.imagePaths.get(id);
      if (asset) {
        this.referencedAssets.add(asset);
        this.addInline(
          `<img data-asset="${escapeAttr(asset)}" alt="${escapeAttr(this.imageAlt)}" class="folio-book-image" />`,
          ''
        );
      }
    }
  }

  private text(text: string): void {
    const paragraph = this.paragraph;
    if (!paragraph || this.skippedDepth) return;
    const name = this.stack.at(-1);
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

  private addInline(html: string, text: string): void {
    const paragraph = this.paragraph!;
    let linkMarkup: string | undefined;
    if (this.link?.bookmark) {
      linkMarkup = `<a data-docx-target="${this.link.bookmark.index}">`;
    } else if (this.link?.url) {
      linkMarkup = `<a href="${escapeAttr(this.link.url)}" target="_blank" rel="noopener noreferrer">`;
    }
    if (
      paragraph.parts.length &&
      (paragraph.charCount + text.length > PARAGRAPH_CHARS ||
        paragraph.htmlLength + html.length + (linkMarkup?.length ?? 0) > CHAPTER_HTML / 2)
    )
      this.endParagraph(true);
    if (linkMarkup !== paragraph.linkMarkup) {
      this.closeInlineLink(paragraph);
      if (linkMarkup) {
        paragraph.parts.push(linkMarkup);
        paragraph.htmlLength += linkMarkup.length;
        paragraph.linkMarkup = linkMarkup;
      }
    }
    paragraph.parts.push(html);
    paragraph.charCount += text.length;
    paragraph.htmlLength += html.length;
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

  private openTable(name: string, tag: SaxesTagNS): void {
    if (name === 'tbl') {
      this.tableDepth++;
      if (this.tableDepth > 1) this.openTableFrame('<table><tbody>', '</tbody></table>');
    } else if (!this.tableDepth) {
      return;
    } else if (name === 'tr') {
      this.rowHeaders.push(false);
      this.openTableFrame('<tr>', '</tr>');
    } else if (name === 'tblHeader') {
      const value = wordAttribute(tag, 'val');
      if (this.rowHeaders.length)
        this.rowHeaders[this.rowHeaders.length - 1] =
          value !== '0' && value !== 'false' && value !== 'off';
    } else if (name === 'tc') {
      const cellTag = this.rowHeaders.at(-1) ? 'th' : 'td';
      this.cells.push({ tag: cellTag, openingIndex: this.tableParts.length });
      this.openTableFrame(`<${cellTag}>`, `</${cellTag}>`);
    } else if (name === 'gridSpan') {
      const cell = this.cells.at(-1);
      const span = Number(wordAttribute(tag, 'val'));
      if (cell && Number.isInteger(span) && span > 1 && span <= 1000) {
        const opening = `<${cell.tag} colspan="${span}">`;
        this.tableParts[cell.openingIndex] = opening;
        this.tableFrames.at(-1)!.opening = opening;
      }
    }
  }

  private openTableFrame(opening: string, closing: string): void {
    this.pushTableHtml(opening);
    this.tableFrames.push({ opening, closing });
  }

  private closeTableFrame(): void {
    const frame = this.tableFrames.pop();
    if (frame) this.pushTableHtml(frame.closing);
  }

  private pushTableHtml(html: string): void {
    this.tableParts.push(html);
    this.tableLength += html.length;
  }

  private close(): void {
    const depth = this.stack.length;
    const name = this.stack.pop();
    if (!this.bodyDepth) return;
    if (depth === this.bodyDepth) this.bodyDepth = 0;
    if (this.skippedDepth) {
      if (depth === this.skippedDepth) this.skippedDepth = 0;
      return;
    }
    if (name === 'p' && this.paragraph) {
      this.endParagraph();
      this.paragraph = undefined;
    } else if (name === 'hyperlink') {
      if (this.paragraph) this.closeInlineLink(this.paragraph);
      this.link = undefined;
    } else if (name === 'tc' && this.tableDepth) {
      this.cells.pop();
      this.closeTableFrame();
    } else if (name === 'tr' && this.tableDepth) {
      this.rowHeaders.pop();
      this.closeTableFrame();
      if (
        this.tableDepth === 1 &&
        (this.tableLength >= CHAPTER_HTML / 2 || this.tableChars >= PARAGRAPH_CHARS)
      ) {
        this.emitTableBlock();
      }
    } else if (name === 'tbl') {
      this.tableDepth--;
      if (this.tableDepth > 0) this.closeTableFrame();
      else this.emitTableBlock();
    }
  }

  private emitTableBlock(): void {
    if (!this.tableParts.length) return;
    const closing = this.tableFrames
      .map((frame) => frame.closing)
      .reverse()
      .join('');
    this.addBlock({
      html: `<table><tbody>${this.tableParts.join('')}${closing}</tbody></table>`,
      charCount: this.tableChars,
      bookmarks: this.tableBookmarks,
    });
    this.tableParts = [];
    this.tableBookmarks = [];
    this.tableLength = 0;
    this.tableChars = 0;
    for (const { opening } of this.tableFrames) this.pushTableHtml(opening);
  }

  private endParagraph(continuing = false): void {
    const paragraph = this.paragraph!;
    this.closeInlineLink(paragraph);
    const style = this.style(paragraph.styleId);
    const tocLevel = style?.tocLevel;
    const outline = paragraph.outline ?? style?.outline;
    const title = paragraph.title.trim();
    const heading =
      !paragraph.continuation &&
      !this.tableDepth &&
      tocLevel === undefined &&
      outline !== undefined &&
      outline < 9 &&
      title;

    if (!continuing && tocLevel !== undefined && paragraph.tocAnchor && paragraph.tocTitle.trim()) {
      this.fieldTocEntries.push({
        bookmark: paragraph.tocAnchor,
        level: tocLevel,
        title: paragraph.tocTitle.trim(),
      });
    }
    if (heading) {
      this.emitChapter();
      this.chapterTitle = title;
      const chapterIndex = this.chapterIds.length;
      this.chapterId = `docx-${paragraph.id && /^[\da-f]{1,16}$/i.test(paragraph.id) ? paragraph.id : chapterIndex}`;
      this.headingEntries.push({
        level: outline,
        item: { id: `docx-heading-${chapterIndex}`, title, chapterIndex, children: [] },
      });
    }
    if (paragraph.parts.length || paragraph.bookmarks.length) {
      const alignment = paragraph.alignment ?? style?.alignment;
      const tag = heading ? `h${Math.min(outline + 1, 6)}` : 'p';
      const bookmarkHtml = paragraph.bookmarks
        .map((bookmark) => `<span id="${bookmarkId(bookmark)}"></span>`)
        .join('');
      const content = bookmarkHtml + paragraph.parts.join('');
      const numId = paragraph.numId ?? style?.numId;
      const listHtml =
        !heading && !paragraph.continuation && numId && numId !== '0'
          ? this.numbering.wrap(numId, paragraph.numLevel ?? style?.numLevel ?? 0, content)
          : undefined;
      const html =
        listHtml ??
        `<${tag}${alignment ? ` style="text-align:${alignment}"` : ''}>${content}</${tag}>`;
      if (this.tableDepth) {
        if (
          this.tableLength + html.length > CHAPTER_HTML / 2 ||
          this.tableChars + paragraph.charCount > PARAGRAPH_CHARS
        ) {
          this.emitTableBlock();
        }
        this.pushTableHtml(html);
        this.tableChars += paragraph.charCount;
        this.tableBookmarks.push(...paragraph.bookmarks);
      } else {
        this.addBlock({ html, charCount: paragraph.charCount, bookmarks: paragraph.bookmarks });
      }
    }

    if (continuing) {
      paragraph.parts = [];
      paragraph.bookmarks = [];
      paragraph.charCount = 0;
      paragraph.htmlLength = 0;
      paragraph.continuation = true;
    }
  }

  private addBlock({ html, charCount, bookmarks }: Block): void {
    if (
      this.chapterParts.length &&
      (this.chapterChars + charCount > CHAPTER_CHARS ||
        this.chapterHtmlLength + html.length > CHAPTER_HTML ||
        this.chapterParts.length >= CHAPTER_BLOCKS)
    )
      this.emitChapter();
    for (const bookmark of bookmarks) bookmark.chapterIndex ??= this.chapterIds.length;
    const endOfTagName = html.search(/[ >]/);
    this.chapterParts.push(
      `${html.slice(0, endOfTagName)} data-block="${this.chapterParts.length}"${html.slice(endOfTagName)}`
    );
    this.chapterChars += charCount;
    this.chapterHtmlLength += html.length;
  }

  private emitChapter(): void {
    if (!this.chapterParts.length) return;
    const chapterIndex = this.chapterIds.length;
    let chapterId = this.chapterId ?? `docx-${chapterIndex}`;
    if (this.usedChapterIds.has(chapterId)) chapterId = `docx-chapter-${chapterIndex}`;
    this.usedChapterIds.add(chapterId);
    const html = this.chapterParts.join('');
    if (html.includes(' data-docx-target="')) this.linkedChapters.push(chapterIndex);
    this.emit({
      pathHash: this.pathHash,
      chapterIndex,
      chapterId,
      title: this.chapterTitle,
      html,
      charCount: this.chapterChars,
      cumulativeCharOffset: this.totalChars,
      blockCount: this.chapterParts.length,
    });
    this.chapterIds.push(chapterId);
    this.chapterWeights.push(Math.max(1, this.chapterChars));
    this.totalChars += this.chapterChars;
    this.chapterParts = [];
    this.chapterChars = 0;
    this.chapterHtmlLength = 0;
    this.chapterTitle = '';
    this.chapterId = undefined;
  }

  finish(): TocItem[] {
    if (!this.foundBody) throw new Error('DOCX document body is missing');
    if (!this.chapterIds.length && !this.chapterParts.length)
      this.addBlock({ html: '<p></p>', charCount: 0, bookmarks: [] });
    this.emitChapter();
    const entries: TocEntry[] = [];
    const seen = new Set<number>();
    for (const { bookmark, level, title } of this.fieldTocEntries) {
      if (bookmark.chapterIndex === undefined || seen.has(bookmark.index)) continue;
      seen.add(bookmark.index);
      const id = bookmarkId(bookmark);
      entries.push({
        level,
        item: { id, title, chapterIndex: bookmark.chapterIndex, anchorId: id, children: [] },
      });
    }
    return buildToc(entries.length ? entries : this.headingEntries);
  }

  resolveLinks(html: string): string {
    return html.replace(/ data-docx-target="(\d+)"/g, (_, index: string) => {
      const bookmark = this.bookmarkLookup[Number(index)];
      return bookmark?.chapterIndex === undefined
        ? ''
        : ` href="#${bookmarkId(bookmark)}" data-docx-chapter="${bookmark.chapterIndex}"`;
    });
  }
}
