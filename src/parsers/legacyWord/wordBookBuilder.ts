import type { TocItem } from '@/types/book';
import { escapeAttr, escapeHtml } from '@/utils/xmlSanitize';
import type { ParseJob } from '../core/abstractBookParser';
import { renderMetafile } from '../metafile/renderMetafile';
import {
  boundedBlocks,
  WORD_CHAPTER_CHARS,
  WordStyle,
  type WordBlock,
  type WordDetails,
  type WordImageBlock,
  type WordParagraph,
  type WordRun,
} from './wordBlocks';

const CHAPTER_BLOCK_LIMIT = 512;
const MIN_BODY_BEFORE_HEADING_SPLIT = 1024;

function renderRun({ text, style, imageMarkup }: WordRun): string {
  if (imageMarkup) return imageMarkup;
  let html = escapeHtml(text).replace(/\n/g, '<br>');
  if (style & WordStyle.Bold) html = `<strong>${html}</strong>`;
  if (style & WordStyle.Italic) html = `<em>${html}</em>`;
  if (style & WordStyle.Underline) html = `<u>${html}</u>`;
  if (style & WordStyle.Strike) html = `<s>${html}</s>`;
  return html;
}

export class WordBookBuilder {
  private readonly chapterIds: string[] = [];
  private readonly chapterWeights: number[] = [];
  private readonly toc: TocItem[] = [];
  private readonly ancestors: { level: number; item: TocItem }[] = [];
  private readonly images = new Set<string>();
  private readonly failedImages = new Set<string>();
  private html: string[] = [];
  private title = '';
  private charCount = 0;
  private inlineImageChars = 0;
  private bodyChars = 0;
  private totalChars = 0;
  private headingCount = 0;
  private embeddedTitleMatched = false;

  constructor(
    private readonly job: ParseJob,
    private readonly format: 'doc' | 'rtf',
    private readonly details: WordDetails
  ) {}

  async build(blocks: Iterable<WordBlock>, fileName: string) {
    for (const block of boundedBlocks(blocks)) {
      if (block.kind === 'image') {
        if (!(await this.storeImage(block))) continue;
        if (this.shouldSplit(0, '')) await this.finishChapter();
        this.appendImage(block.assetId);
        continue;
      }
      const text = block.runs.map((run) => run.text).join('');
      const imageChars = block.runs.reduce(
        (length, run) => length + (run.imageMarkup?.length ?? 0),
        0
      );
      const sceneSeparator = isSceneSeparator(text);
      const headingTitle =
        block.heading && !sceneSeparator ? text.trim().replace(/\s+/g, ' ').slice(0, 512) : '';
      this.matchEmbeddedTitle(text);
      if (this.shouldSplit(text.length + imageChars, headingTitle)) {
        const write = this.finishChapter();
        if (write) await write;
      }
      this.appendParagraph(block, text, headingTitle, sceneSeparator);
      this.inlineImageChars += imageChars;
    }
    if (this.html.length || !this.chapterIds.length) await this.finishChapter();
    const fileStem = fileName.replace(/\.[^.]+$/, '') || fileName;
    return {
      title: this.embeddedTitleMatched ? this.details.title!.trim() : fileStem,
      authors: this.details.authors ?? [],
      chapterCount: this.chapterIds.length,
      totalChars: this.totalChars,
      chapterIds: this.chapterIds,
      chapterWeights: this.chapterWeights,
      toc: this.toc,
    };
  }

  private matchEmbeddedTitle(text: string) {
    // RTF may fill details while yielding blocks. Match only against the title known here.
    if (
      this.details.title &&
      !this.embeddedTitleMatched &&
      normalizeTitle(text) === normalizeTitle(this.details.title)
    ) {
      this.embeddedTitleMatched = true;
    }
  }

  private shouldSplit(length: number, headingTitle: string): boolean {
    return (
      this.html.length > 0 &&
      ((Boolean(headingTitle) && this.bodyChars >= MIN_BODY_BEFORE_HEADING_SPLIT) ||
        this.charCount + this.inlineImageChars + length > WORD_CHAPTER_CHARS ||
        this.html.length >= CHAPTER_BLOCK_LIMIT)
    );
  }

  private finishChapter() {
    const chapterIndex = this.chapterIds.length;
    const chapterId = `${this.format}-${chapterIndex}`;
    const write = this.job.writer.chapter({
      chapterIndex,
      chapterId,
      title: this.title,
      charCount: this.charCount,
      html: this.html.join(''),
      cumulativeCharOffset: this.totalChars,
      blockCount: this.html.length,
    });
    this.chapterIds.push(chapterId);
    this.chapterWeights.push(Math.max(1, this.charCount));
    this.totalChars += this.charCount;
    this.charCount = 0;
    this.inlineImageChars = 0;
    this.bodyChars = 0;
    this.title = '';
    this.html = [];
    return write;
  }

  private async storeImage({ assetId, blob: source }: WordImageBlock): Promise<boolean> {
    if (this.images.has(assetId)) return true;
    if (!source || this.failedImages.has(assetId)) return false;
    this.job.throwIfAborted();
    const blob =
      source.type === 'image/wmf' || source.type === 'image/emf'
        ? await renderMetafile(this.job, source)
        : source instanceof Blob
          ? source
          : undefined;
    this.job.throwIfAborted();
    if (!blob) {
      this.failedImages.add(assetId);
      return false;
    }
    await this.job.writer.asset({ assetId, blob, mimeType: blob.type });
    this.images.add(assetId);
    return true;
  }

  private appendImage(assetId: string) {
    const dataBlock = `data-block="${this.html.length}"`;
    this.html.push(
      `<div ${dataBlock}><img class="folio-book-image" data-asset="${escapeAttr(assetId)}" alt=""></div>`
    );
  }

  private appendParagraph(
    block: WordParagraph,
    text: string,
    headingTitle: string,
    sceneSeparator: boolean
  ) {
    const dataBlock = `data-block="${this.html.length}"`;
    let anchor = '';
    if (headingTitle && block.heading) {
      anchor = ` id="${this.addHeading(headingTitle, block.heading)}"`;
    } else if (!sceneSeparator) {
      this.bodyChars += text.trim().length;
    }
    const tag = headingTitle ? `h${Math.min(block.heading!, 6)}` : 'p';
    const content = block.runs.map(renderRun).join('');
    const centered = sceneSeparator ? ' style="text-align:center;text-indent:0"' : '';
    this.html.push(`<${tag} ${dataBlock}${anchor}${centered}>${content || '<br>'}</${tag}>`);
    this.charCount += text.length;
  }

  private addHeading(title: string, level: number): string {
    this.title ||= title;
    const id = `${this.format}-heading-${this.headingCount++}`;
    const chapterIndex = this.chapterIds.length;
    const item: TocItem = { id, title, chapterIndex, anchorId: id, children: [] };
    while (this.ancestors.length && this.ancestors.at(-1)!.level >= level) this.ancestors.pop();
    (this.ancestors.at(-1)?.item.children ?? this.toc).push(item);
    this.ancestors.push({ level, item });
    return id;
  }
}

function normalizeTitle(text: string): string {
  return text.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();
}

function isSceneSeparator(text: string): boolean {
  return /^(?:[*＊∗⁂⁎★☆✦✧]+|[-–—−_]{2,}|[.·…•●]{3,})$/u.test(text.replace(/\s/g, ''));
}
