import type { BookChapterMetrics } from '@/reader/chapterMetrics';

const DEFAULT_PX_PER_1500_CHARS = 780;

export function estimateChapterHeight(metrics: BookChapterMetrics, index: number) {
  const weight = metrics.weights[index] ?? 1500;
  return Math.max(360, Math.round((weight / 1500) * DEFAULT_PX_PER_1500_CHARS));
}

export function sumChapterHeights(start: number, end: number, height: (index: number) => number) {
  let sum = 0;
  for (let index = start; index < end; index++) sum += height(index);
  return sum;
}
