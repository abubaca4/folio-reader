import { isFixedPageFormat } from '@/types/book';
import type { BookMetadata, ChapterRecord } from '@/types/book';

const VIRTUAL_CHARS_PER_PAGE = 1024;

export function hasChapterToc(
  book: BookMetadata | null,
  fixedPages: boolean,
  noSections: boolean
): boolean {
  if (!book) return false;
  if (fixedPages) return book.toc.length > 0;
  const firstItem = book.toc[0];
  return (
    !noSections &&
    (book.chapterCount > 1 ||
      book.toc.length > 1 ||
      !!firstItem?.children.length ||
      (book.format !== 'fb2' && !!firstItem?.anchorId))
  );
}

export interface BookChapterMetrics {
  fixedPages?: boolean;
  chapterCount: number;
  weights: number[];
  cumulativeStarts: number[];
  totalWeight: number;
  totalVirtualPages: number;
  charsPerPage: number;
}

export function buildChapterMetrics(
  book: BookMetadata,
  cachedChapters?: ChapterRecord[],
  charsPerPage: number = VIRTUAL_CHARS_PER_PAGE
): BookChapterMetrics {
  const pageChars = Math.max(
    256,
    Math.round(Number.isFinite(charsPerPage) ? charsPerPage : VIRTUAL_CHARS_PER_PAGE)
  );
  const count = Math.max(1, book.chapterCount);
  if (isFixedPageFormat(book.format)) {
    return {
      fixedPages: true,
      chapterCount: count,
      weights: Array(count).fill(1),
      cumulativeStarts: Array.from({ length: count }, (_, i) => i),
      totalWeight: count,
      totalVirtualPages: count,
      charsPerPage: 1,
    };
  }
  const weights = resolveChapterWeights(book, cachedChapters, count, pageChars);

  const cumulativeStarts: number[] = [];
  let running = 0;
  for (let i = 0; i < count; i++) {
    cumulativeStarts[i] = running;
    running += weights[i] ?? 1;
  }

  const totalWeight = Math.max(1, running);
  const totalVirtualPages = Math.max(1, Math.ceil(totalWeight / pageChars));

  return {
    chapterCount: count,
    weights,
    cumulativeStarts,
    totalWeight,
    totalVirtualPages,
    charsPerPage: pageChars,
  };
}

function resolveChapterWeights(
  book: BookMetadata,
  cachedChapters: ChapterRecord[] | undefined,
  count: number,
  pageChars: number
): number[] {
  const weights: number[] = [];

  if (book.chapterWeights && book.chapterWeights.length === count) {
    for (let i = 0; i < count; i++) {
      weights[i] = Math.max(1, book.chapterWeights[i] ?? pageChars);
    }
  } else if (cachedChapters && cachedChapters.length === count) {
    for (let i = 0; i < count; i++) {
      weights[i] = Math.max(1, cachedChapters[i]?.charCount ?? pageChars);
    }
  } else {
    const cachedMap = new Map<number, number>();
    if (cachedChapters) {
      for (const ch of cachedChapters) {
        cachedMap.set(ch.chapterIndex, Math.max(1, ch.charCount));
      }
    }
    for (let i = 0; i < count; i++) {
      weights[i] = cachedMap.get(i) ?? pageChars;
    }
  }
  return weights;
}

export function computeGlobalPercent(
  metrics: BookChapterMetrics,
  chapterIndex: number,
  chapterFraction: number
): number {
  const clampedIdx = Math.max(0, Math.min(metrics.chapterCount - 1, chapterIndex));
  if (metrics.fixedPages) return (clampedIdx * 100) / Math.max(1, metrics.chapterCount - 1);
  const clampedFrac = Math.max(0, Math.min(1, chapterFraction));
  const start = metrics.cumulativeStarts[clampedIdx] ?? 0;
  const weight = metrics.weights[clampedIdx] ?? 1;
  const raw = ((start + weight * clampedFrac) / metrics.totalWeight) * 100;
  return Math.max(0, Math.min(100, Math.round(raw * 100) / 100));
}

export function globalPercentToLocation(
  metrics: BookChapterMetrics,
  percent: number
): { chapterIndex: number; chapterFraction: number } {
  const clampedPct = Math.max(0, Math.min(100, percent));
  if (metrics.fixedPages)
    return {
      chapterIndex: Math.round((clampedPct * (metrics.chapterCount - 1)) / 100),
      chapterFraction: 0,
    };
  if (clampedPct >= 100) {
    return { chapterIndex: metrics.chapterCount - 1, chapterFraction: 1 };
  }
  const targetChar = (clampedPct / 100) * metrics.totalWeight;
  for (let i = 0; i < metrics.chapterCount; i++) {
    const start = metrics.cumulativeStarts[i] ?? 0;
    const weight = metrics.weights[i] ?? 1;
    if (targetChar <= start + weight || i === metrics.chapterCount - 1) {
      const frac = Math.max(0, Math.min(1, (targetChar - start) / weight));
      return { chapterIndex: i, chapterFraction: frac };
    }
  }
  return { chapterIndex: 0, chapterFraction: 0 };
}

export function getVirtualPageNumber(metrics: BookChapterMetrics, globalPercent: number): number {
  const clamped = Math.max(0, Math.min(100, globalPercent));
  if (metrics.fixedPages) return Math.round((clamped * (metrics.chapterCount - 1)) / 100) + 1;
  const page = Math.floor((clamped / 100) * (metrics.totalVirtualPages - 1)) + 1;
  return Math.max(1, Math.min(metrics.totalVirtualPages, page));
}

export function virtualPageToLocation(
  metrics: BookChapterMetrics,
  oneBasedPage: number
): { chapterIndex: number; chapterFraction: number; globalPercent: number } {
  const clampedPage = Math.max(1, Math.min(metrics.totalVirtualPages, Math.round(oneBasedPage)));
  const percent =
    metrics.totalVirtualPages <= 1
      ? 0
      : ((clampedPage - 1) / (metrics.totalVirtualPages - 1)) * 100;
  const loc = globalPercentToLocation(metrics, percent);
  return {
    ...loc,
    globalPercent: Math.round(percent * 100) / 100,
  };
}

export function getChapterTocStats(
  metrics: BookChapterMetrics,
  chapterIndex: number
): { startPercent: number; startPage: number; pageLength: number } {
  const idx = Math.max(0, Math.min(metrics.chapterCount - 1, chapterIndex));
  if (metrics.fixedPages)
    return {
      startPercent: computeGlobalPercent(metrics, idx, 0),
      startPage: idx + 1,
      pageLength: 1,
    };
  const start = metrics.cumulativeStarts[idx] ?? 0;
  const weight = metrics.weights[idx] ?? 1;
  const pageChars = Math.max(1, metrics.charsPerPage || VIRTUAL_CHARS_PER_PAGE);
  const startPercent = Math.round((start / metrics.totalWeight) * 100 * 10) / 10;
  const startPage = Math.max(1, Math.floor(start / pageChars) + 1);
  const pageLength = Math.max(1, Math.round(weight / pageChars));
  return { startPercent, startPage, pageLength };
}

// Virtual page within a chapter (1-based), shared by all reading
// modes so the in-chapter count matches the overall status bar and
// the TOC: total from the chapter's virtual page length, current
// page from the in-chapter fraction.
export function getChapterVirtualPage(
  metrics: BookChapterMetrics,
  chapterIndex: number,
  fraction: number
): { page: number; total: number } {
  const total = Math.max(1, getChapterTocStats(metrics, chapterIndex).pageLength);
  const clamped = Math.max(0, Math.min(1, fraction));
  const page = Math.max(1, Math.min(total, Math.floor(clamped * (total - 1)) + 1));
  return { page, total };
}

export function getChapterTickPercents(metrics: BookChapterMetrics, maxTicks = 120): number[] {
  if (metrics.chapterCount <= 1) return [];
  const boundaries = metrics.chapterCount - 1;
  const step = boundaries <= maxTicks ? 1 : Math.ceil(boundaries / maxTicks);
  const ticks: number[] = [];
  for (let i = 1; i < metrics.chapterCount; i += step) {
    const start = metrics.cumulativeStarts[i] ?? 0;
    const pct = (start / metrics.totalWeight) * 100;
    if (pct > 0.2 && pct < 99.8) {
      ticks.push(pct);
    }
  }
  return ticks;
}
