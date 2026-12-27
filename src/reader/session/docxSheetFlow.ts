import { createRangeAtCharOffset, measureAnchorRect } from '../anchor';
import { computeGlobalPercent, type BookChapterMetrics } from '../chapterMetrics';
import type { BookMetadata, ChapterRecord, ReadingAnchor } from '@/types/book';

type SheetSource = Pick<ChapterRecord, 'chapterIndex' | 'chapterId' | 'title'> & {
  blockStart: number;
};

export interface DocxSheetFlow {
  chapter: ChapterRecord;
  sources: SheetSource[];
  end: number;
}

export function docxSheetRange(book: BookMetadata | null, index: number, sheet: boolean) {
  const starts = sheet && book?.format === 'docx' ? book.docxSheetStarts : undefined;
  if (!starts?.length) return [index, index + 1] as const;
  let low = 0;
  let high = starts.length;
  while (low + 1 < high) {
    const mid = (low + high) >>> 1;
    if (starts[mid]! <= index) low = mid;
    else high = mid;
  }
  const start = starts[low]!;
  const end = starts[low + 1] ?? book!.chapterCount;
  return start <= index && index < end && end - start <= 32
    ? ([start, end] as const)
    : ([index, index + 1] as const);
}

export function composeDocxSheet(chapters: ChapterRecord[]): DocxSheetFlow {
  const sources: SheetSource[] = [];
  let blockCount = 0;
  const html = chapters.map(({ chapterId, chapterIndex, title, html, blockCount: count }) => {
    const blockStart = blockCount;
    sources.push({ chapterId, chapterIndex, title, blockStart });
    blockCount += count;
    // The DOCX emitter puts data-block first on each top-level block.
    return html.replace(
      /<([a-z][a-z0-9]*) data-block="(\d+)"/g,
      (_, tag: string, block: string) =>
        `<${tag} data-block="${blockStart + Number(block)}" data-sheet-source="${chapterIndex}"`
    );
  });
  return {
    chapter: { ...chapters[0]!, html: html.join(''), blockCount },
    sources,
    end: chapters.at(-1)!.chapterIndex + 1,
  };
}

export function sheetSourceSelector(index: number) {
  return `[data-sheet-source="${index}"]`;
}

function sourceBlocks(prose: HTMLElement, index: number) {
  return Array.from(
    prose.querySelectorAll<HTMLElement>(
      `${sheetSourceSelector(index)}:not([data-docx-sheet-empty])`
    )
  );
}

function blockWeight(block: HTMLElement) {
  return Math.max(1, block.textContent?.length ?? 0);
}

export function locateSheetFraction(prose: HTMLElement, index: number, fraction: number) {
  const blocks = sourceBlocks(prose, index);
  let offset = Math.round(
    Math.min(1, Math.max(0, fraction)) *
      blocks.reduce((total, block) => total + blockWeight(block), 0)
  );
  for (const [i, blockEl] of blocks.entries()) {
    const weight = blockWeight(blockEl);
    if (offset >= weight && i < blocks.length - 1) {
      offset -= weight;
      continue;
    }
    const charOffset = Math.min(offset, blockEl.textContent?.length ?? 0);
    const location = { blockEl, charOffset };
    const rect = measureAnchorRect({
      ...location,
      range: createRangeAtCharOffset(blockEl, charOffset),
      blockIndex: Number(blockEl.dataset.block),
      matchQuality: 'exact',
    });
    return { rect, location };
  }
  return null;
}

export function sourceSheetLocation(
  prose: HTMLElement,
  flow: DocxSheetFlow,
  anchor: ReadingAnchor,
  metrics: BookChapterMetrics
) {
  let source = flow.sources[0]!;
  for (const candidate of flow.sources) {
    if (candidate.blockStart > anchor.blockIndex) break;
    source = candidate;
  }
  let total = 0;
  let offset = 0;
  for (const block of sourceBlocks(prose, source.chapterIndex)) {
    const weight = blockWeight(block);
    const index = Number(block.dataset.block);
    total += weight;
    if (index < anchor.blockIndex) offset += weight;
    if (index === anchor.blockIndex) offset += anchor.charOffset;
  }
  const fraction = Math.min(1, offset / Math.max(1, total));
  return {
    fraction,
    title: source.title,
    anchor: {
      ...anchor,
      chapterId: source.chapterId,
      chapterIndex: source.chapterIndex,
      blockIndex: anchor.blockIndex - source.blockStart,
      globalPercent: computeGlobalPercent(metrics, source.chapterIndex, fraction),
    },
  };
}

export function toSheetAnchor(flow: DocxSheetFlow, index: number, anchor: ReadingAnchor) {
  const source = flow.sources[index - flow.chapter.chapterIndex];
  return { ...anchor, blockIndex: (source?.blockStart ?? 0) + anchor.blockIndex };
}
