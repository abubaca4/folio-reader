import { useCallback, useLayoutEffect } from 'preact/hooks';
import { buildAnchorFromBlock, capturePaginatedAnchor } from '@/reader/anchor';
import { columnTopAnchor } from '@/reader/columnLayout';
import { computeGlobalPercent } from '@/reader/chapterMetrics';
import type { ReadingAnchor } from '@/types/book';
import type { PaginatedViewProps } from '../PaginatedView';
import { COLUMN_GAP } from '../documentLayout/ColumnViewport';
import { paginatedLocation } from './paginatedLocation';
import { alignSheetStage, getPannedSheetStage, visibleSheetRect } from './sheetNavigation';
import type { ColumnState } from './usePaginatedColumns';

export function usePaginatedLocation(props: PaginatedViewProps, state: ColumnState) {
  const { chapter, metrics, sheetFlow, anchorCaptureRef, onLocationChange } = props;
  const { proseRef, columnsRef, pageIndexRef, totalPagesRef, origin, lastAnchorRef } = state;
  const chapterFraction = useCallback(
    (idx: number, count: number) => {
      const prefix = origin?.progress ?? 0;
      if (count + prefix <= 1) return 0;
      return (idx + prefix) / (count + prefix - 1);
    },
    [origin]
  );

  const captureCurrentAnchor = usePaginatedAnchor(props, state, chapterFraction);

  const currentLocation = useCallback(() => {
    const count = Math.max(1, totalPagesRef.current);
    const fraction = chapterFraction(Math.min(pageIndexRef.current, count - 1), count);
    return paginatedLocation(
      proseRef.current,
      metrics,
      chapter.title,
      fraction,
      captureCurrentAnchor(),
      sheetFlow
    );
  }, [
    captureCurrentAnchor,
    chapter.title,
    chapterFraction,
    metrics,
    sheetFlow,
    totalPagesRef,
    pageIndexRef,
    proseRef,
  ]);

  useLayoutEffect(() => {
    if (!anchorCaptureRef) return;
    const capture = () => currentLocation().anchor;
    anchorCaptureRef.current = capture;
    return () => {
      if (anchorCaptureRef.current === capture) {
        anchorCaptureRef.current = null;
      }
    };
  }, [anchorCaptureRef, currentLocation]);

  const emitCurrentLocation = useCallback(() => {
    // Mid-slide-animation rects are interpolated: capturing an anchor
    // from them stores a line from the wrong page (the next resize /
    // fullscreen snapshot then lands there — position walks away per
    // toggle). The transitionend handler re-emits once settled.
    const colsEl = columnsRef.current;
    if (colsEl && typeof colsEl.getAnimations === 'function') {
      if (colsEl.getAnimations().some((a) => a.playState === 'running')) return;
    }
    const location = currentLocation();
    lastAnchorRef.current = location.anchor;
    onLocationChange(location);
  }, [currentLocation, onLocationChange, columnsRef, lastAnchorRef]);
  return { captureCurrentAnchor, emitCurrentLocation };
}

function usePaginatedAnchor(
  { book, chapter, metrics }: PaginatedViewProps,
  {
    proseRef,
    viewportRef,
    columnsRef,
    stageRef,
    pageIndexRef,
    totalPagesRef,
    origin,
    alignedSheet,
    sheetAnchor,
  }: ColumnState,
  chapterFraction: (index: number, count: number) => number
) {
  return useCallback((): ReadingAnchor => {
    const prose = proseRef.current;
    const viewport = viewportRef.current;
    const cols = columnsRef.current;
    const count = Math.max(1, totalPagesRef.current);
    const idx = Math.min(pageIndexRef.current, count - 1);
    const fraction = chapterFraction(idx, count);
    const globalPercent = computeGlobalPercent(metrics, chapter.chapterIndex, fraction);
    const pannedStage = getPannedSheetStage(stageRef.current, alignedSheet.current);
    if (sheetAnchor.current && !pannedStage) return { ...sheetAnchor.current, globalPercent };
    if (origin && idx === 0) {
      const percent =
        book.format === 'txt'
          ? computeGlobalPercent(
              metrics,
              chapter.chapterIndex,
              origin.anchor.charOffset / Math.max(1, chapter.charCount)
            )
          : globalPercent;
      return { ...origin.anchor, globalPercent: percent };
    }

    if (prose && viewport) {
      let prevTransition: string | null = null;
      if (cols) {
        prevTransition = cols.style.transition;
        cols.style.transition = 'none';
        void cols.offsetHeight;
      }
      try {
        const viewportRect = viewport.getBoundingClientRect();
        const rect = pannedStage ? visibleSheetRect(viewportRect, pannedStage) : viewportRect;
        return columnTopAnchor(
          prose,
          rect,
          capturePaginatedAnchor(prose, rect, chapter, globalPercent)
        );
      } finally {
        if (cols && prevTransition !== null) {
          cols.style.transition = prevTransition;
        }
      }
    }

    const dummy = document.createElement('div');
    return buildAnchorFromBlock(chapter, dummy, 0, globalPercent);
  }, [
    book.format,
    chapter,
    metrics,
    chapterFraction,
    origin,
    proseRef,
    viewportRef,
    columnsRef,
    stageRef,
    pageIndexRef,
    totalPagesRef,
    alignedSheet,
    sheetAnchor,
  ]);
}

export function useVisiblePaginatedLocation(
  { sheet = false, chapter, initialTarget }: PaginatedViewProps,
  {
    stageRef,
    proseRef,
    columnsRef,
    layout,
    canPanSheet,
    pageIndex,
    pageIndexRef,
    totalPages,
    totalPagesRef,
    origin,
    restorePrefix,
    animateSlide,
    geometryRevision,
    alignedSheet,
    sheetAnchor,
    slideFromNextColumn,
  }: ColumnState,
  emitCurrentLocation: () => void
) {
  useLayoutEffect(() => {
    const stage = stageRef.current;
    const prose = proseRef.current;
    if (!sheet || !stage || !prose || pageIndex !== pageIndexRef.current) return;
    alignedSheet.current = alignSheetStage(stage, prose, canPanSheet ? sheetAnchor.current : null);
  }, [
    sheet,
    canPanSheet,
    layout.scale,
    pageIndex,
    chapter.chapterIndex,
    initialTarget.revision,
    geometryRevision,
    stageRef,
    proseRef,
    pageIndexRef,
    alignedSheet,
    sheetAnchor,
  ]);

  useLayoutEffect(() => {
    if (
      !layout.measured ||
      pageIndex !== pageIndexRef.current ||
      totalPages !== totalPagesRef.current ||
      !!origin !== !!restorePrefix.current
    )
      return;
    if (slideFromNextColumn.current) {
      slideFromNextColumn.current = false;
      const cols = columnsRef.current;
      if (cols && animateSlide) {
        // Reflow can leave both pages at index zero. Place the outgoing
        // column on screen before starting the usual backward transition.
        const destination = cols.style.transform;
        cols.style.transition = 'none';
        cols.style.transform = `translate3d(-${(pageIndex + 1) * (layout.pageWidth + COLUMN_GAP)}px, 0px, 0)`;
        void cols.offsetWidth;
        cols.style.transition = '';
        cols.style.transform = destination;
      }
    }
    emitCurrentLocation();
  }, [
    layout,
    pageIndex,
    origin,
    totalPages,
    emitCurrentLocation,
    animateSlide,
    geometryRevision,
    initialTarget.revision,
    pageIndexRef,
    totalPagesRef,
    restorePrefix,
    slideFromNextColumn,
    columnsRef,
  ]);
}
