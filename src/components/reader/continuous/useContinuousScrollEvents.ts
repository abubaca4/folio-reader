import { useRef } from 'preact/hooks';
import { getDocumentScrollY, getDocumentViewportHeight } from '@/reader/scrollChrome';
import { useScrollFrameCleanup, useWindowScrollListener } from '../scroll/useScrollIntent';
import { findVisibleSection } from './visibleChapter';
import type {
  ChapterWindowBounds,
  ContinuousChapters,
  ContinuousElementRef,
  ContinuousPosition,
  ContinuousScrollViewProps,
} from '../ContinuousScrollView';

export function useContinuousScrollEvents({
  props,
  bounds,
  scrollerRef,
  position,
  chapters,
  alignmentFrameRef,
  emitLocation,
}: {
  props: ContinuousScrollViewProps;
  bounds: ChapterWindowBounds;
  scrollerRef: ContinuousElementRef;
  position: ContinuousPosition;
  chapters: ContinuousChapters;
  alignmentFrameRef: { current: number | null };
  emitLocation: (index: number) => void;
}) {
  const {
    book: { chapterCount },
    onScrollDelta,
    getTopChromeInset,
  } = props;
  const { windowStart, windowEnd } = bounds;
  const { sectionRefs, getChapterHeight } = chapters;
  const {
    activeChapterIndex,
    setActiveChapterIndex,
    scrollTargetRef,
    pendingScrollTargetRef,
    lastScrollTopRef,
    anchorStabilizeRef,
    appliedRevisionRef,
    cancelTarget,
  } = position;
  const rafPendingRef = useRef<number | null>(null);

  const handleWindowScrollRef = useRef<() => void>(() => {});
  handleWindowScrollRef.current = () => {
    if (pendingScrollTargetRef.current !== null) return;
    const st = getDocumentScrollY();
    const delta = st - lastScrollTopRef.current;
    if (scrollTargetRef.current) {
      if (delta === 0 || alignmentFrameRef.current !== null) return;
      cancelTarget();
    }
    lastScrollTopRef.current = st;
    if (delta !== 0) {
      onScrollDelta?.(delta, st);
    }
    if (rafPendingRef.current !== null) return;
    const revision = appliedRevisionRef.current;
    rafPendingRef.current = requestAnimationFrame(() => {
      rafPendingRef.current = null;
      // A navigation may have started after this probe was queued; never
      // let a stale probe revert the active chapter the target is landing on.
      if (pendingScrollTargetRef.current !== null || appliedRevisionRef.current !== revision)
        return;
      const scroller = scrollerRef.current;
      if (!scroller) return;

      const viewportH = getDocumentViewportHeight();
      const visibleTop = Math.max(getTopChromeInset?.() ?? 0, scroller.getBoundingClientRect().top);
      const probeY = visibleTop + Math.min(80, viewportH * 0.2);

      const matchedIdx = findVisibleSection(
        sectionRefs.current,
        { windowStart, windowEnd },
        probeY
      );

      if (matchedIdx !== null) {
        if (matchedIdx !== activeChapterIndex) {
          const el = sectionRefs.current.get(matchedIdx);
          if (el) {
            anchorStabilizeRef.current = {
              chapterIndex: matchedIdx,
              prevTop: el.getBoundingClientRect().top,
            };
          }
          setActiveChapterIndex(matchedIdx);
        }
        emitLocation(matchedIdx);
        return;
      }

      // If user dragged scrollbar outside mounted window into spacers, map scrollY -> chapterIndex.
      const scrollMid = getDocumentScrollY() + Math.min(80, viewportH * 0.2);
      const targetIdx = findEstimatedSection(
        scrollMid,
        chapterCount,
        getChapterHeight,
        activeChapterIndex
      );

      if (targetIdx !== activeChapterIndex) {
        anchorStabilizeRef.current = null;
        setActiveChapterIndex(targetIdx);
      }
      emitLocation(targetIdx);
    });
  };

  useWindowScrollListener(handleWindowScrollRef);

  useScrollFrameCleanup(rafPendingRef);
}

function findEstimatedSection(
  scrollMid: number,
  chapterCount: number,
  getChapterHeight: (index: number) => number,
  activeChapterIndex: number
): number {
  let acc = 0;
  let targetIdx = activeChapterIndex;
  for (let i = 0; i < chapterCount; i++) {
    const h = getChapterHeight(i);
    if (scrollMid < acc + h || i === chapterCount - 1) {
      targetIdx = i;
      break;
    }
    acc += h;
  }
  return targetIdx;
}
