import { putAssetsBatch, putBookMetadata, putChaptersBatch } from '@/storage/db';
import type { AssetRecord, BookMetadata, ChapterRecord, TocItem } from '@/types/book';
import { escapeAttr, escapeHtml } from '@/utils/xmlSanitize';
import { parserVersion } from './core/parserVersion';
import type { ParseContext } from './core/contracts';

export const WORD_CHAPTER_CHARS = 40 * 1024;
const CHAPTER_BLOCK_LIMIT = 512;
const CHAPTER_BATCH_SIZE = 8;
const MIN_BODY_BEFORE_HEADING_SPLIT = 1024;

export const enum WordStyle {
  Bold = 1,
  Italic = 2,
  Underline = 4,
  Strike = 8,
}

export interface WordRun {
  text: string;
  style: number;
}

export interface WordParagraph {
  kind: 'paragraph';
  runs: WordRun[];
  heading?: number;
}

export interface WordImage {
  kind: 'image';
  assetId: string;
  blob: Blob;
}

export type WordBlock = WordParagraph | WordImage;

export interface WordDetails {
  title?: string;
  authors?: string[];
}

export function rasterType(bytes: Uint8Array): string | undefined {
  if (
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  )
    return 'image/png';
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  return undefined;
}

function renderRun({ text, style }: WordRun): string {
  let html = escapeHtml(text).replace(/\n/g, '<br>');
  if (style & WordStyle.Bold) html = `<strong>${html}</strong>`;
  if (style & WordStyle.Italic) html = `<em>${html}</em>`;
  if (style & WordStyle.Underline) html = `<u>${html}</u>`;
  if (style & WordStyle.Strike) html = `<s>${html}</s>`;
  return html;
}

function* splitParagraph(block: WordParagraph): Generator<WordParagraph> {
  let runs: WordRun[] = [];
  let length = 0;
  let heading = block.heading;
  for (const run of block.runs) {
    let start = 0;
    while (run.text.length - start > WORD_CHAPTER_CHARS - length) {
      const limit = start + WORD_CHAPTER_CHARS - length;
      const breakAt = limit > start ? run.text.lastIndexOf(' ', limit - 1) : -1;
      const previousUnit = limit > start ? run.text.charCodeAt(limit - 1) : 0;
      let end = limit;
      if (breakAt >= Math.max(start, limit - 256)) end = breakAt + 1;
      else if (previousUnit >= 0xd800 && previousUnit <= 0xdbff) end--;
      if (end > start) runs.push({ text: run.text.slice(start, end), style: run.style });
      yield { kind: 'paragraph', runs, heading };
      heading = undefined;
      runs = [];
      length = 0;
      start = Math.max(start, end);
    }
    if (start < run.text.length) {
      runs.push({ text: run.text.slice(start), style: run.style });
      length += run.text.length - start;
    }
  }
  if (runs.length || !block.runs.length) yield { kind: 'paragraph', runs, heading };
}

function* boundedBlocks(blocks: Iterable<WordBlock>): Generator<WordBlock> {
  for (const block of blocks) {
    if (block.kind === 'image') yield block;
    else yield* splitParagraph(block);
  }
}

function normalizeTitle(text: string): string {
  return text.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();
}

function isSceneSeparator(text: string): boolean {
  return /^(?:[*＊∗⁂⁎★☆✦✧]+|[-–—−_]{2,}|[.·…•●]{3,})$/u.test(text.replace(/\s/g, ''));
}

export async function saveWordBook(
  ctx: ParseContext,
  format: 'doc' | 'rtf',
  blocks: Iterable<WordBlock>,
  details: WordDetails
): Promise<BookMetadata> {
  const {
    pathHash,
    relativePath,
    fileName,
    fileSize,
    opfsKey,
    archiveInnerPath,
    zipCodepage,
    contentHash,
  } = ctx;
  const chapterIds: string[] = [];
  const chapterWeights: number[] = [];
  const batch: ChapterRecord[] = [];
  const toc: TocItem[] = [];
  const ancestors: { level: number; item: TocItem }[] = [];
  const images = new Set<string>();
  let html: string[] = [];
  let title = '';
  let charCount = 0;
  let bodyChars = 0;
  let totalChars = 0;
  let headingCount = 0;
  let embeddedTitleMatched = false;

  const finishChapter = () => {
    const chapterIndex = chapterIds.length;
    const chapterId = `${format}-${chapterIndex}`;
    batch.push({
      pathHash,
      chapterIndex,
      chapterId,
      title,
      charCount,
      html: html.join(''),
      cumulativeCharOffset: totalChars,
      blockCount: html.length,
    });
    chapterIds.push(chapterId);
    chapterWeights.push(Math.max(1, charCount));
    totalChars += charCount;
    charCount = 0;
    bodyChars = 0;
    title = '';
    html = [];
  };

  for (const block of boundedBlocks(blocks)) {
    const text = block.kind === 'paragraph' ? block.runs.map((run) => run.text).join('') : '';
    const sceneSeparator = isSceneSeparator(text);
    const headingTitle =
      block.kind === 'paragraph' && block.heading && !sceneSeparator
        ? text.trim().replace(/\s+/g, ' ').slice(0, 512)
        : '';
    if (
      details.title &&
      !embeddedTitleMatched &&
      normalizeTitle(text) === normalizeTitle(details.title)
    ) {
      embeddedTitleMatched = true;
    }
    if (
      html.length &&
      ((headingTitle && bodyChars >= MIN_BODY_BEFORE_HEADING_SPLIT) ||
        charCount + text.length > WORD_CHAPTER_CHARS ||
        html.length >= CHAPTER_BLOCK_LIMIT)
    ) {
      finishChapter();
      if (batch.length >= CHAPTER_BATCH_SIZE) await putChaptersBatch(batch.splice(0));
    }
    const dataBlock = `data-block="${html.length}"`;
    if (block.kind === 'image') {
      if (!images.has(block.assetId)) {
        const asset: AssetRecord = {
          pathHash,
          assetId: block.assetId,
          blob: block.blob,
          mimeType: block.blob.type,
        };
        await putAssetsBatch([asset]);
        images.add(block.assetId);
      }
      html.push(
        `<div ${dataBlock}><img class="folio-book-image" data-asset="${escapeAttr(block.assetId)}" alt=""></div>`
      );
      continue;
    }
    let anchor = '';
    if (headingTitle && block.heading) {
      title ||= headingTitle;
      const chapterIndex = chapterIds.length;
      const id = `${format}-heading-${headingCount++}`;
      const item: TocItem = { id, title: headingTitle, chapterIndex, anchorId: id, children: [] };
      while (ancestors.length && ancestors.at(-1)!.level >= block.heading) ancestors.pop();
      (ancestors.at(-1)?.item.children ?? toc).push(item);
      ancestors.push({ level: block.heading, item });
      anchor = ` id="${id}"`;
    } else if (!sceneSeparator) {
      bodyChars += text.trim().length;
    }
    const tag = headingTitle ? `h${Math.min(block.heading!, 6)}` : 'p';
    const content = block.runs.map(renderRun).join('');
    const centered = sceneSeparator ? ' style="text-align:center;text-indent:0"' : '';
    html.push(`<${tag} ${dataBlock}${anchor}${centered}>${content || '<br>'}</${tag}>`);
    charCount += text.length;
  }
  if (html.length || !chapterIds.length) finishChapter();
  if (batch.length) await putChaptersBatch(batch);

  const now = Date.now();
  const fileStem = fileName.replace(/\.[^.]+$/, '') || fileName;
  const metadata: BookMetadata = {
    pathHash,
    relativePath,
    fileName,
    format,
    title: embeddedTitleMatched ? details.title!.trim() : fileStem,
    authors: details.authors ?? [],
    genres: [],
    chapterCount: chapterIds.length,
    totalChars,
    fileSize,
    parserVersion: parserVersion(format),
    isPinned: false,
    lastOpenedAt: ctx.cachedWithoutReading ? 0 : now,
    cachedWithoutReading: ctx.cachedWithoutReading,
    addedAt: now,
    opfsKey,
    archiveInnerPath,
    zipCodepage,
    contentHash,
    chapterWeights,
    chapterIds,
    toc,
  };
  await putBookMetadata(metadata);
  ctx.onProgress?.({ stage: 'saving', percent: 100 });
  return metadata;
}
