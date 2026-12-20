import type { ChapterRecord } from '@/types/book';
import { type Block, CHAPTER_BLOCKS, CHAPTER_CHARS, CHAPTER_HTML } from './documentTypes';

export class DocumentChapters {
  readonly chapterIds: string[] = [];
  readonly chapterWeights: number[] = [];
  readonly linkedChapters: number[] = [];
  totalChars = 0;
  private readonly usedChapterIds = new Set<string>();
  private chapterParts: string[] = [];
  private chapterTitle = '';
  private chapterId: string | undefined;
  private chapterChars = 0;
  private chapterHtmlLength = 0;

  constructor(
    private readonly pathHash: string,
    private readonly emit: (chapter: ChapterRecord) => void
  ) {}

  startHeading(title: string, id: string | undefined): number {
    this.emitChapter();
    this.chapterTitle = title;
    const chapterIndex = this.chapterIds.length;
    this.chapterId = `docx-${id && /^[\da-f]{1,16}$/i.test(id) ? id : chapterIndex}`;
    return chapterIndex;
  }

  addBlock({ html, charCount, bookmarks }: Block): void {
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

  finish(): void {
    if (!this.chapterIds.length && !this.chapterParts.length)
      this.addBlock({ html: '<p></p>', charCount: 0, bookmarks: [] });
    this.emitChapter();
  }
}
