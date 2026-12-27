import { getChapterVirtualPage, type BookChapterMetrics } from '@/reader/chapterMetrics';
import { sourceSheetLocation, type DocxSheetFlow } from '@/reader/session/docxSheetFlow';
import type { ReadingAnchor } from '@/types/book';
import type { ReaderLocationUpdate } from '@/types/reader';

export function paginatedLocation(
  prose: HTMLElement | null,
  metrics: BookChapterMetrics,
  title: string,
  fraction: number,
  anchor: ReadingAnchor,
  flow?: DocxSheetFlow
): ReaderLocationUpdate {
  if (flow && prose) {
    const source = sourceSheetLocation(prose, flow, anchor, metrics);
    ({ title, fraction, anchor } = source);
  }
  // Match the virtual pages in the status bar and both scroll modes.
  const virtualPage = getChapterVirtualPage(metrics, anchor.chapterIndex, fraction);
  return {
    chapterIndex: anchor.chapterIndex,
    chapterTitle: title,
    chapterFraction: fraction,
    globalPercent: anchor.globalPercent,
    pageInChapter: virtualPage.page,
    totalPagesInChapter: virtualPage.total,
    anchor,
  };
}
