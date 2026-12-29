import { useCallback, useEffect, useLayoutEffect, useRef } from 'preact/hooks';
import { adjacentColumnAnchor } from '@/reader/columnLayout';
import type { ReadingAnchor } from '@/types/book';
import type { PaginatedViewProps } from '../PaginatedView';
import { COLUMN_GAP } from '../documentLayout/ColumnViewport';
import type { ColumnPosition, ColumnState } from './usePaginatedColumns';

export function usePaginatedTurns(
  props: PaginatedViewProps,
  state: ColumnState,
  column: ColumnPosition,
  captureCurrentAnchor: () => ReadingAnchor
) {
  const { sheet = false, animation, book, chapter, turnRequest, onRequestChapter } = props;
  const {
    pageIndexRef,
    totalPagesRef,
    origin,
    chapterEnd,
    layoutTarget,
    sheetAnchor,
    setPageIndex,
    setAnimateSlide,
    setFadeKey,
    setCoverTurn,
    slideFromNextColumn,
    fadeKey,
    viewportRef,
  } = state;
  const stepLine = usePaginatedLineTurns(props, state, column, captureCurrentAnchor);

  const turnPage = useCallback(
    (direction: 'prev' | 'next') => {
      const backwards = direction === 'prev';
      const destination = pageIndexRef.current + (backwards ? -1 : 1);
      if (destination < 0 && origin) {
        stepLine(-1, true);
        slideFromNextColumn.current = animation === 'slide';
      } else if (destination < 0 || destination >= totalPagesRef.current) {
        const index = backwards ? chapter.chapterIndex - 1 : chapterEnd;
        if (index >= 0 && index < book.chapterCount) onRequestChapter(index, backwards);
        return;
      } else {
        layoutTarget.current = null;
        sheetAnchor.current = null;
        setPageIndex(destination);
      }
      setAnimateSlide(animation === 'slide');
      if (animation === 'fade') setFadeKey((k) => k + 1);
      if (animation === 'cover') {
        setCoverTurn((prev) => ({ dir: direction, seq: (prev?.seq ?? 0) + 1 }));
      }
    },
    [
      animation,
      book.chapterCount,
      chapter.chapterIndex,
      chapterEnd,
      onRequestChapter,
      origin,
      stepLine,
      pageIndexRef,
      totalPagesRef,
      layoutTarget,
      sheetAnchor,
      setPageIndex,
      setAnimateSlide,
      setFadeKey,
      setCoverTurn,
      slideFromNextColumn,
    ]
  );

  // Handle imperative page turn requests (keyboard shortcuts / toolbar / tap zones).
  const handledTurnSeqRef = useRef(turnRequest?.seq ?? 0);
  useEffect(() => {
    if (!turnRequest || turnRequest.seq === handledTurnSeqRef.current) return;
    handledTurnSeqRef.current = turnRequest.seq;
    if (turnRequest.lines && !sheet) {
      stepLine(turnRequest.direction === 'next' ? turnRequest.lines : -turnRequest.lines);
    } else {
      turnPage(turnRequest.direction);
    }
  }, [sheet, stepLine, turnRequest, turnPage]);
  useLayoutEffect(() => {
    if (fadeKey && animation === 'fade') {
      viewportRef.current?.animate?.([{ opacity: 0.28 }, { opacity: 1 }], {
        duration: 380,
        easing: 'ease-out',
      });
    }
  }, [fadeKey, animation, viewportRef]);
  return { stepLine, turnPage };
}

function usePaginatedLineTurns(
  { book, chapter, initialTarget, onRequestChapter }: PaginatedViewProps,
  { proseRef, columnsRef, layoutRef, pageIndexRef, origin }: ColumnState,
  { position, resetOrigin }: ColumnPosition,
  captureCurrentAnchor: () => ReadingAnchor
) {
  return useCallback(
    (steps: number, previousPage = false) => {
      const prose = proseRef.current;
      const cols = columnsRef.current;
      if (!prose || !cols) return;
      const current = captureCurrentAnchor();
      if (steps < 0) resetOrigin();
      const next = adjacentColumnAnchor(
        prose,
        cols,
        current,
        layoutRef.current.pageWidth + COLUMN_GAP,
        steps,
        previousPage
      );
      if (next) {
        position({ ...initialTarget, kind: 'anchor', anchor: next });
      } else if (steps < 0 && (pageIndexRef.current > 0 || origin)) {
        position({ ...initialTarget, kind: 'start' });
      } else {
        const index = chapter.chapterIndex + Math.sign(steps);
        if (index >= 0 && index < book.chapterCount) onRequestChapter(index, steps < 0);
      }
    },
    [
      book.chapterCount,
      captureCurrentAnchor,
      chapter.chapterIndex,
      initialTarget,
      onRequestChapter,
      origin,
      position,
      resetOrigin,
      proseRef,
      columnsRef,
      layoutRef,
      pageIndexRef,
    ]
  );
}
