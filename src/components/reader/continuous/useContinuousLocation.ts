import { useCallback, useLayoutEffect } from 'preact/hooks';
import { buildAnchorFromBlock, captureVerticalAnchor } from '@/reader/anchor';
import { computeGlobalPercent, getChapterVirtualPage } from '@/reader/chapterMetrics';
import { getDocumentViewportHeight } from '@/reader/scrollChrome';
import type { ReadingAnchor } from '@/types/book';
import { retainedScrollAnchor } from '../scroll/useScrollIntent';
import { findVisibleSection } from './visibleChapter';
import type {
  ChapterWindowBounds,
  ContinuousChapters,
  ContinuousElementRef,
  ContinuousPosition,
  ContinuousScrollViewProps,
} from '../ContinuousScrollView';

export function useContinuousLocation(
  { book, metrics, getTopChromeInset, onLocationChange }: ContinuousScrollViewProps,
  scrollerRef: ContinuousElementRef,
  { scrollTargetRef, lastScrollTopRef }: ContinuousPosition,
  { sectionRefs, loadedChapters }: ContinuousChapters
) {
  const emitLocation = useCallback(
    (targetIdx: number) => {
      const scroller = scrollerRef.current;
      const sectionEl = sectionRefs.current.get(targetIdx);
      const chapter = loadedChapters.get(targetIdx);
      if (!scroller || !chapter) return;

      const visibleTop = Math.max(getTopChromeInset?.() ?? 0, scroller.getBoundingClientRect().top);
      let fraction = 0;
      if (sectionEl) {
        const sRect = sectionEl.getBoundingClientRect();
        const scrollable = Math.max(1, sRect.height);
        fraction = Math.max(0, Math.min(1, (visibleTop - sRect.top) / scrollable));
      }

      const globalPercent = computeGlobalPercent(metrics, targetIdx, fraction);
      const retained = retainedScrollAnchor(
        scrollTargetRef.current,
        lastScrollTopRef.current,
        book.format === 'txt'
      );
      const anchor: ReadingAnchor =
        retained ??
        (sectionEl
          ? captureVerticalAnchor(sectionEl, visibleTop, chapter, globalPercent)
          : buildAnchorFromBlock(chapter, document.createElement('div'), 0, globalPercent));
      const virtualPage = getChapterVirtualPage(metrics, targetIdx, fraction);

      onLocationChange({
        chapterIndex: targetIdx,
        chapterTitle: chapter.title,
        chapterFraction: fraction,
        globalPercent: anchor.globalPercent,
        pageInChapter: virtualPage.page,
        totalPagesInChapter: virtualPage.total,
        anchor,
      });
    },
    [
      book.format,
      getTopChromeInset,
      loadedChapters,
      metrics,
      onLocationChange,
      scrollerRef,
      sectionRefs,
      scrollTargetRef,
      lastScrollTopRef,
    ]
  );
  return emitLocation;
}

export function useContinuousAnchorCapture(
  { book, metrics, getTopChromeInset, anchorCaptureRef }: ContinuousScrollViewProps,
  { windowStart, windowEnd }: ChapterWindowBounds,
  scrollerRef: ContinuousElementRef,
  {
    scrollTargetRef,
    lastScrollTopRef,
    pendingScrollTargetRef,
    activeChapterIndex,
  }: ContinuousPosition,
  { sectionRefs, loadedChaptersRef }: ContinuousChapters
) {
  const captureCurrentAnchor = useCallback((): ReadingAnchor | null => {
    const pending = pendingScrollTargetRef.current;
    if (pending?.anchor) return pending.anchor;
    const retained = retainedScrollAnchor(
      scrollTargetRef.current,
      lastScrollTopRef.current,
      book.format === 'txt'
    );
    if (retained) return retained;
    const scroller = scrollerRef.current;
    if (!scroller) return null;

    const viewportH = getDocumentViewportHeight();
    const visibleTop = Math.max(getTopChromeInset?.() ?? 0, scroller.getBoundingClientRect().top);
    const probeY = visibleTop + Math.min(40, Math.max(8, viewportH * 0.1));

    const matchedIdx = findVisibleSection(
      sectionRefs.current,
      { windowStart, windowEnd },
      probeY,
      visibleTop + 4
    );

    const targetIdx = matchedIdx ?? activeChapterIndex;
    const sectionEl = sectionRefs.current.get(targetIdx);
    const targetChapter = loadedChaptersRef.current.get(targetIdx);
    if (!sectionEl || !targetChapter) {
      return pendingScrollTargetRef.current?.anchor ?? null;
    }

    const sRect = sectionEl.getBoundingClientRect();
    const fraction = Math.max(0, Math.min(1, (visibleTop - sRect.top) / Math.max(1, sRect.height)));
    const globalPercent = computeGlobalPercent(metrics, targetIdx, fraction);
    return captureVerticalAnchor(sectionEl, visibleTop, targetChapter, globalPercent);
  }, [
    activeChapterIndex,
    book.format,
    getTopChromeInset,
    metrics,
    windowStart,
    windowEnd,
    pendingScrollTargetRef,
    scrollTargetRef,
    lastScrollTopRef,
    scrollerRef,
    sectionRefs,
    loadedChaptersRef,
  ]);

  useLayoutEffect(() => {
    if (!anchorCaptureRef) return;
    anchorCaptureRef.current = captureCurrentAnchor;
    return () => {
      if (anchorCaptureRef.current === captureCurrentAnchor) {
        anchorCaptureRef.current = null;
      }
    };
  }, [anchorCaptureRef, captureCurrentAnchor]);
}
