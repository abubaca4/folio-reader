import type { ChapterWindowBounds } from '../ContinuousScrollView';

export function findVisibleSection(
  sections: Map<number, HTMLElement>,
  { windowStart, windowEnd }: ChapterWindowBounds,
  probeY: number,
  anchorBoundary?: number
): number | null {
  const minimumBottom = anchorBoundary ?? probeY;
  let firstVisible: number | null = null;
  for (let index = windowStart; index <= windowEnd; index++) {
    const section = sections.get(index);
    if (!section) continue;
    const rect = section.getBoundingClientRect();
    if (rect.top <= probeY && rect.bottom >= minimumBottom) return index;
    // At anchor capture, retain the first section below the chrome when
    // the viewport probe lands in a gap.
    if (anchorBoundary !== undefined && firstVisible === null && rect.bottom > minimumBottom) {
      firstVisible = index;
    }
  }
  return firstVisible;
}
