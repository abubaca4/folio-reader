import { buildAnchorFromBlock } from '@/reader/anchor';
import { startColumnsAt } from '@/reader/columnLayout';
import type { ChapterRecord, ReadingAnchor } from '@/types/book';

interface ColumnOriginOptions {
  prose: HTMLElement | null;
  chapter: ChapterRecord;
  targetAnchor?: ReadingAnchor;
  location?: {
    blockEl: HTMLElement | null;
    charOffset: number;
  } | null;
  page: number;
  offsetPx: number;
  pageHeight: number;
  lineHeight: number;
}

export function readSheetAnchor(
  chapter: ChapterRecord,
  position: ColumnOriginOptions['location'],
  target?: ReadingAnchor
) {
  if (!position?.blockEl) return null;
  return buildAnchorFromBlock(
    chapter,
    position.blockEl,
    position.charOffset,
    target?.globalPercent ?? 0
  );
}

export function reflowFromTarget(options: ColumnOriginOptions) {
  const { prose, chapter, targetAnchor, location, page, offsetPx, pageHeight, lineHeight } =
    options;
  if (!prose || !location?.blockEl) return null;
  const { blockEl, charOffset } = location;
  const isBelowFirstLine = offsetPx > lineHeight / 2;
  if (!isBelowFirstLine && !targetAnchor?.charOffset) return null;
  if (!charOffset && blockEl === prose.querySelector('[data-block]')) return null;
  return {
    page,
    progress: page + (isBelowFirstLine ? offsetPx / pageHeight : 0),
    anchor: buildAnchorFromBlock(chapter, blockEl, charOffset, targetAnchor?.globalPercent ?? 0),
    restore: startColumnsAt(prose, blockEl, charOffset),
  };
}
