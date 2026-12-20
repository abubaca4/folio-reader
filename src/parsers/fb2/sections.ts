import type { ChapterRecord, TocItem } from '@/types/book';
import { escapeHtml } from '@/utils/xmlSanitize';
import type { BoundedBookWriter } from '../core/boundedBookWriter';
import { getAttr } from './attributes';

type Chapter = Pick<ChapterRecord, 'chapterId' | 'title' | 'html' | 'charCount' | 'blockCount'>;

class Section {
  title = '';
  firstChapterIndex: number | null = null;
  readonly tocChildren: TocItem[] = [];
  htmlParts: string[] = [];
  charCount = 0;
  blockCount = 0;
  hasBodyContent = false;
  inTitle = false;
  hasCapturedTitle = false;
  readonly titleParts: string[] = [];

  constructor(
    readonly id: string,
    readonly implicit = false
  ) {}

  captureTitle() {
    this.inTitle = false;
    this.hasCapturedTitle = true;
    this.title = this.titleParts.join('').replace(/\s+/g, ' ').trim();
    this.titleParts.length = 0;
    if (!this.title) return;
    this.htmlParts.unshift(
      `<h2 class="fb2-chapter-title" data-block="${this.blockCount++}">${escapeHtml(this.title)}</h2>`
    );
    this.charCount += this.title.length;
  }
}

export class Fb2Sections {
  private readonly stack: Section[] = [];
  private readonly toc: TocItem[] = [];
  private readonly chapterWeights: number[] = [];
  private readonly chapterIds: string[] = [];
  private totalChars = 0;
  private tocId = 0;

  constructor(
    private readonly writer: BoundedBookWriter,
    private readonly bookTitle: () => string
  ) {}

  get current() {
    return this.stack.at(-1);
  }

  get output() {
    return {
      chapterCount: this.chapterIds.length,
      chapterWeights: this.chapterWeights,
      chapterIds: this.chapterIds,
      totalChars: this.totalChars,
      toc: this.toc,
    };
  }

  ensureIntro() {
    if (this.current) return this.current;
    const index = this.chapterIds.length;
    const section = new Section(index === 0 ? 'intro' : `intro-${index}`, true);
    this.stack.push(section);
    return section;
  }

  open(attrs: Record<string, string>) {
    const parent = this.current;
    let write: Promise<void> | undefined;
    if (parent?.implicit) {
      write = this.close(false);
    } else if (parent?.hasBodyContent) {
      write = this.emitSection(parent);
    }
    this.stack.push(new Section(getAttr(attrs, 'id') ?? ''));
    return write;
  }

  close(allowTitleOnly: boolean) {
    const section = this.stack.pop();
    if (!section) return;
    if (section.implicit) {
      return this.closeIntro(section, allowTitleOnly);
    }
    const write =
      section.hasBodyContent || !section.tocChildren.length ? this.emitSection(section) : undefined;
    const item = this.entry(
      section.title || `Section ${(section.firstChapterIndex ?? 0) + 1}`,
      section.firstChapterIndex ?? Math.max(0, this.chapterIds.length - 1),
      section.id,
      section.tocChildren
    );
    const parent = this.current;
    if (parent) {
      parent.firstChapterIndex ??= item.chapterIndex;
      parent.tocChildren.push(item);
    } else {
      this.toc.push(item);
    }
    return write;
  }

  finish(): Promise<void> | undefined {
    while (this.current) {
      const write = this.close(true);
      if (write) return write.then(() => this.finish());
    }
  }

  frontMatter(chapter: Chapter) {
    this.toc.push(this.entry(chapter.title, this.chapterIds.length, chapter.chapterId, []));
    return this.emit(chapter);
  }

  private closeIntro(section: Section, allowTitleOnly: boolean) {
    if (!section.hasBodyContent && !(allowTitleOnly && !this.chapterIds.length && section.title)) {
      return;
    }
    const write = this.emitSection(section);
    this.toc.push(
      this.entry(
        section.title || this.bookTitle(),
        section.firstChapterIndex ?? 0,
        section.id,
        section.tocChildren
      )
    );
    return write;
  }

  private entry(title: string, chapterIndex: number, anchorId: string, children: TocItem[]) {
    return {
      id: `toc-${this.tocId++}`,
      title,
      chapterIndex,
      anchorId: anchorId || undefined,
      children,
    };
  }

  private emitSection(section: Section) {
    const index = this.chapterIds.length;
    section.firstChapterIndex ??= index;
    const write = this.emit({
      chapterId: section.id || `sec-${index}`,
      title: section.title || this.bookTitle(),
      html: section.htmlParts.join(''),
      charCount: section.charCount,
      blockCount: section.blockCount,
    });
    section.htmlParts = [];
    section.charCount = 0;
    section.blockCount = 0;
    section.hasBodyContent = false;
    return write;
  }

  private emit(chapter: Chapter) {
    const write = this.writer.chapter({
      ...chapter,
      chapterIndex: this.chapterIds.length,
      cumulativeCharOffset: this.totalChars,
    });
    this.totalChars += chapter.charCount;
    this.chapterWeights.push(Math.max(1, chapter.charCount));
    this.chapterIds.push(chapter.chapterId);
    return write;
  }
}
