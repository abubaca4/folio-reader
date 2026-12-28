import type { ChapterRecord } from '@/types/book';
import {
  type Block,
  CHAPTER_BLOCKS,
  CHAPTER_CHARS,
  CHAPTER_HTML,
  renderSheetBlock,
} from './documentTypes';

const SHEET_GROUP_CHAPTERS = 32;

export class DocumentChapters {
  readonly chapterIds: string[] = [];
  readonly chapterWeights: number[] = [];
  readonly deferredChapters: number[] = [];
  readonly docxSheetStarts: number[] = [];
  totalChars = 0;
  private readonly usedChapterIds = new Set<string>();
  private chapterParts: string[] = [];
  private chapterTitle = '';
  private chapterId: string | undefined;
  private chapterChars = 0;
  private chapterBlocks = 0;
  private chapterHtmlLength = 0;
  private chapterBreakBefore = false;
  private chapterHasContent = false;
  private sheetGroupHasContent = false;
  private sheetGroupChars = 0;
  private sheetGroupBytes = 0;
  private sheetGroupBlocks = 0;
  private readonly encoder = new TextEncoder();

  constructor(private readonly emit: (chapter: Omit<ChapterRecord, 'pathHash'>) => void) {}

  startHeading(title: string, id: string | undefined): number {
    if (this.chapterBlocks) this.emitChapter();
    this.chapterTitle = title;
    const chapterIndex = this.chapterIds.length;
    this.chapterId = `docx-${id && /^[\da-f]{1,16}$/i.test(id) ? id : chapterIndex}`;
    return chapterIndex;
  }

  addBlock(block: Block): void {
    const { charCount, bookmarks, sheetBreakBefore, sheetBreakOnly, sheetGap } = block;
    const html = renderSheetBlock(block);
    if (
      !sheetGap &&
      this.chapterBlocks &&
      (this.chapterChars + charCount > CHAPTER_CHARS ||
        this.chapterHtmlLength + html.length > CHAPTER_HTML ||
        this.chapterBlocks >= CHAPTER_BLOCKS)
    )
      this.emitChapter();
    if (!this.chapterHasContent && !sheetBreakOnly) {
      this.chapterHasContent = true;
      this.chapterBreakBefore = sheetBreakBefore === true;
    }
    for (const bookmark of bookmarks) bookmark.chapterIndex ??= this.chapterIds.length;
    if (sheetGap) this.chapterParts.push(html);
    else {
      const endOfTagName = html.search(/[ >]/);
      this.chapterParts.push(
        `${html.slice(0, endOfTagName)} data-block="${this.chapterBlocks++}"${html.slice(endOfTagName)}`
      );
    }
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
    this.addChapterToSheetGroup(chapterIndex, html);
    if (html.includes(' data-docx-target="') || html.includes(' data-docx-section="'))
      this.deferredChapters.push(chapterIndex);
    this.emit({
      chapterIndex,
      chapterId,
      title: this.chapterTitle,
      html,
      charCount: this.chapterChars,
      cumulativeCharOffset: this.totalChars,
      blockCount: this.chapterBlocks,
    });
    this.chapterIds.push(chapterId);
    this.chapterWeights.push(Math.max(1, this.chapterChars));
    this.totalChars += this.chapterChars;
    this.chapterParts = [];
    this.chapterChars = 0;
    this.chapterBlocks = 0;
    this.chapterHtmlLength = 0;
    this.chapterBreakBefore = false;
    this.chapterHasContent = false;
    this.chapterTitle = '';
    this.chapterId = undefined;
  }

  private addChapterToSheetGroup(chapterIndex: number, html: string): void {
    const bytes = this.encoder.encode(html).byteLength;
    const groupStart = this.docxSheetStarts.at(-1);
    if (
      groupStart === undefined ||
      (this.chapterBreakBefore && this.sheetGroupHasContent) ||
      chapterIndex - groupStart >= SHEET_GROUP_CHAPTERS ||
      this.sheetGroupChars + this.chapterChars > CHAPTER_CHARS ||
      this.sheetGroupBytes + bytes > CHAPTER_HTML ||
      this.sheetGroupBlocks + this.chapterParts.length > CHAPTER_BLOCKS
    ) {
      this.docxSheetStarts.push(chapterIndex);
      this.sheetGroupChars = 0;
      this.sheetGroupBytes = 0;
      this.sheetGroupBlocks = 0;
      this.sheetGroupHasContent = false;
    }
    this.sheetGroupChars += this.chapterChars;
    this.sheetGroupBytes += bytes;
    this.sheetGroupBlocks += this.chapterParts.length;
    this.sheetGroupHasContent ||= this.chapterHasContent;
  }

  finish(): void {
    if (!this.chapterIds.length && !this.chapterBlocks)
      this.addBlock({ html: '<p></p>', charCount: 0, bookmarks: [] });
    this.emitChapter();
  }
}
