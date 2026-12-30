import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import { hydrateChapterImages } from '@/reader/chapterLoader';
import { createExternalImageLoader } from '@/reader/externalImages/chapterImages';
import type { ReadingAnchor } from '@/types/book';
import type { PaginatedViewProps } from '../PaginatedView';
import { COLUMN_GAP } from '../documentLayout/ColumnViewport';
import { resolveSheetGeometry, type SheetFit } from '../documentLayout/sheetGeometry';
import { readSheetAnchor, reflowFromTarget } from './columnOrigin';
import { measureColumnStage } from './measureColumnStage';
import { resolveColumnTarget, type PaginatedTarget } from './readerTarget';
import { getPannedSheetStage } from './sheetNavigation';

export function useColumnState({
  sheet = false,
  sheetFlow,
  book,
  chapter,
  fontSize,
}: PaginatedViewProps) {
  const stageRef = useRef<HTMLDivElement>(null);
  const viewportRef = useRef<HTMLDivElement>(null);
  const columnsRef = useRef<HTMLDivElement>(null);
  const proseRef = useRef<HTMLDivElement>(null);

  const paper = useMemo(
    () => (sheet ? resolveSheetGeometry(book.format === 'docx' ? book.docxPage : undefined) : null),
    [sheet, book.format, book.docxPage]
  );
  const [fit, setFit] = useState<SheetFit>('page');
  const [zoom, setZoom] = useState(1);
  const canPanSheet = sheet && (fit === 'width' || zoom > 1);
  const [layout, setLayout] = useState({
    pageWidth: 640,
    pageHeight: 520,
    scale: 1,
    measured: false,
  });
  const [pageIndex, setPageIndex] = useState(0);
  const [origin, setOrigin] = useState<{
    page: number;
    progress: number;
    anchor: ReadingAnchor;
  } | null>(null);
  const restorePrefix = useRef<(() => void) | null>(null);
  const [geometryRevision, setGeometryRevision] = useState(0);
  const measuredRevision = useRef(0);
  const layoutTarget = useRef<PaginatedTarget | null>(null);
  const sheetAnchor = useRef<ReadingAnchor | null>(null);
  const alignedSheet = useRef<{ left: number; top: number } | null>(null);
  const [totalPages, setTotalPages] = useState(1);
  const [animateSlide, setAnimateSlide] = useState(false);
  const slideFromNextColumn = useRef(false);
  const [fadeKey, setFadeKey] = useState(0);
  const [coverTurn, setCoverTurn] = useState<{ dir: 'prev' | 'next'; seq: number } | null>(null);

  const pageIndexRef = useRef(0);
  const lastAnchorRef = useRef<ReadingAnchor | null>(null);
  const lineHeightRef = useRef(Math.max(1, fontSize * 1.55));
  const layoutRef = useRef(layout);
  const chapterEnd = sheetFlow?.end ?? chapter.chapterIndex + 1;
  const totalPagesRef = useRef(1);
  const appliedRevisionRef = useRef(-1);
  pageIndexRef.current = pageIndex;
  totalPagesRef.current = totalPages;
  layoutRef.current = layout;
  return {
    stageRef,
    viewportRef,
    columnsRef,
    proseRef,
    paper,
    fit,
    setFit,
    zoom,
    setZoom,
    canPanSheet,
    layout,
    setLayout,
    pageIndex,
    setPageIndex,
    origin,
    setOrigin,
    restorePrefix,
    geometryRevision,
    setGeometryRevision,
    measuredRevision,
    layoutTarget,
    sheetAnchor,
    alignedSheet,
    totalPages,
    setTotalPages,
    animateSlide,
    setAnimateSlide,
    slideFromNextColumn,
    fadeKey,
    setFadeKey,
    coverTurn,
    setCoverTurn,
    pageIndexRef,
    lastAnchorRef,
    lineHeightRef,
    layoutRef,
    chapterEnd,
    totalPagesRef,
    appliedRevisionRef,
  };
}

export type ColumnState = ReturnType<typeof useColumnState>;

export function useColumnPosition(
  { sheet = false, sheetFlow, chapter }: PaginatedViewProps,
  {
    proseRef,
    columnsRef,
    layout,
    layoutRef,
    lineHeightRef,
    restorePrefix,
    setOrigin,
    layoutTarget,
    sheetAnchor,
    chapterEnd,
    pageIndexRef,
    setPageIndex,
    totalPagesRef,
    setTotalPages,
    setAnimateSlide,
  }: ColumnState
) {
  const measureLineHeightPx = useCallback((): number | null => {
    const prose = proseRef.current;
    if (!prose) return null;
    const px = Number.parseFloat(getComputedStyle(prose).lineHeight);
    return Number.isFinite(px) && px > 0 ? Math.max(1, px) : null;
  }, [proseRef]);

  const computePageCount = useCallback((): number => {
    // The prose box spans its column fragments. An inline end marker can
    // create an empty final column when the last line exactly fills a page.
    const width = (proseRef.current?.getBoundingClientRect().width ?? 0) / layout.scale;
    const stride = layout.pageWidth + COLUMN_GAP;
    return Math.max(1, Math.round((width + COLUMN_GAP) / stride));
  }, [layout.pageWidth, layout.scale, proseRef]);

  const resetOrigin = useColumnOrigin(chapter, restorePrefix, setOrigin);

  // Rebuild columns from the exact leading character. The hidden prefix remains
  // searchable and is restored before resolving a new chapter-relative target.
  const position = useCallback(
    (target: PaginatedTarget) => {
      layoutTarget.current = target;
      sheetAnchor.current = null;
      resetOrigin();
      setAnimateSlide(false);
      const prose = proseRef.current;
      let count = computePageCount();
      const { page, offsetPx, location } = resolveColumnTarget({
        prose,
        columns: columnsRef.current,
        target,
        layout: layoutRef.current,
        lastPage: count - 1,
        chapterEnd,
        flow: sheetFlow,
      });
      if (sheet) sheetAnchor.current = readSheetAnchor(chapter, location, target.anchor);
      const nextOrigin = sheet
        ? null
        : reflowFromTarget({
            prose,
            chapter,
            targetAnchor: target.anchor,
            location,
            page,
            offsetPx,
            pageHeight: layoutRef.current.pageHeight,
            lineHeight: lineHeightRef.current,
          });
      if (nextOrigin) {
        restorePrefix.current = nextOrigin.restore;
        setOrigin(nextOrigin);
        count = computePageCount();
      }
      pageIndexRef.current = nextOrigin ? 0 : page;
      setPageIndex(pageIndexRef.current);
      setTotalPages(count);
      totalPagesRef.current = count;
    },
    [
      chapter,
      chapterEnd,
      computePageCount,
      resetOrigin,
      sheet,
      sheetFlow,
      proseRef,
      columnsRef,
      layoutRef,
      lineHeightRef,
      restorePrefix,
      setOrigin,
      layoutTarget,
      sheetAnchor,
      pageIndexRef,
      setPageIndex,
      totalPagesRef,
      setTotalPages,
      setAnimateSlide,
    ]
  );
  return { measureLineHeightPx, computePageCount, resetOrigin, position };
}

function useColumnOrigin(
  chapter: PaginatedViewProps['chapter'],
  restorePrefix: ColumnState['restorePrefix'],
  setOrigin: ColumnState['setOrigin']
) {
  const resetOrigin = useCallback(() => {
    restorePrefix.current?.();
    restorePrefix.current = null;
    setOrigin(null);
  }, [restorePrefix, setOrigin]);

  useLayoutEffect(
    () => () => {
      restorePrefix.current?.();
      restorePrefix.current = null;
    },
    [chapter, restorePrefix]
  );
  return resetOrigin;
}

export type ColumnPosition = ReturnType<typeof useColumnPosition>;

export function useColumnStage(
  layoutSignature: string | undefined,
  { stageRef, paper, fit, zoom, lineHeightRef, setLayout }: ColumnState,
  measureLineHeightPx: () => number | null
) {
  const measureStage = useCallback(() => {
    const stage = stageRef.current;
    if (!stage) return;
    const next = measureColumnStage(stage, paper, fit, zoom);
    lineHeightRef.current = measureLineHeightPx() ?? lineHeightRef.current;
    setLayout((prevLayout) =>
      prevLayout.measured &&
      prevLayout.pageWidth === next.pageWidth &&
      prevLayout.pageHeight === next.pageHeight &&
      prevLayout.scale === next.scale
        ? prevLayout
        : next
    );
  }, [measureLineHeightPx, paper, fit, zoom, stageRef, lineHeightRef, setLayout]);

  useLayoutEffect(() => {
    measureStage();
    const stage = stageRef.current;
    if (!stage) return;
    // ResizeObserver is the primary size signal, but Firefox fullscreen
    // transitions can step through intermediate sizes (and lagging screen /
    // visualViewport reports that skew clampToScreenSize) without a final
    // RO delivery once the size settles. Re-measure on window/visualViewport
    // resizes and after fullscreenchange settles so a transiently
    // mis-measured layout is corrected instead of sticking (text could
    // disappear after exiting fullscreen with the stale measured size).
    const onResize = () => measureStage();
    window.addEventListener('resize', onResize);
    const vv = typeof window !== 'undefined' ? window.visualViewport : null;
    vv?.addEventListener('resize', onResize);
    let delayedMeasure: number | null = null;
    const onFullscreenChange = () => {
      measureStage();
      requestAnimationFrame(() => measureStage());
      if (delayedMeasure !== null) window.clearTimeout(delayedMeasure);
      delayedMeasure = window.setTimeout(() => {
        delayedMeasure = null;
        measureStage();
      }, 350);
    };
    document.addEventListener('fullscreenchange', onFullscreenChange);
    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(() => {
        measureStage();
      });
      ro.observe(stage);
    }
    return () => {
      ro?.disconnect();
      window.removeEventListener('resize', onResize);
      vv?.removeEventListener('resize', onResize);
      document.removeEventListener('fullscreenchange', onFullscreenChange);
      if (delayedMeasure !== null) window.clearTimeout(delayedMeasure);
    };
  }, [measureStage, layoutSignature, stageRef]);
}

export function usePaginatedTargets(
  { chapter, layoutSignature, fontSize, initialTarget }: PaginatedViewProps,
  {
    chapterEnd,
    layout,
    appliedRevisionRef,
    measuredRevision,
    geometryRevision,
    lastAnchorRef,
    layoutTarget,
    pageIndexRef,
    totalPagesRef,
    setPageIndex,
    setTotalPages,
  }: ColumnState,
  { position, computePageCount }: ColumnPosition
) {
  useLayoutEffect(() => {
    if (
      !layout.measured ||
      initialTarget.chapterIndex < chapter.chapterIndex ||
      initialTarget.chapterIndex >= chapterEnd
    )
      return;
    const fresh = appliedRevisionRef.current !== initialTarget.revision;
    const assetsChanged = measuredRevision.current !== geometryRevision;
    measuredRevision.current = geometryRevision;
    if (fresh) {
      appliedRevisionRef.current = initialTarget.revision;
      lastAnchorRef.current = null;
    } else if (assetsChanged) {
      // The top line measured before an illustration loaded is provisional.
      // In particular, "end" must still mean the last full-layout column.
      if (layoutTarget.current) {
        position(layoutTarget.current);
      } else {
        // A normal turn superseded that target. Keep the current column.
        const count = computePageCount();
        const page = Math.min(pageIndexRef.current, count - 1);
        pageIndexRef.current = page;
        totalPagesRef.current = count;
        setPageIndex(page);
        setTotalPages(count);
      }
      return;
    }
    const anchor = lastAnchorRef.current;
    position(
      anchor && anchor.chapterIndex >= chapter.chapterIndex && anchor.chapterIndex < chapterEnd
        ? { ...initialTarget, kind: 'anchor', chapterIndex: anchor.chapterIndex, anchor }
        : initialTarget
    );
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- Revision identifies navigation. A fresh prop object must not reset an in-progress page turn.
  }, [
    chapter,
    chapterEnd,
    layout,
    layoutSignature,
    fontSize,
    initialTarget.revision,
    position,
    geometryRevision,
    computePageCount,
  ]);
}

export function usePaginatedImages(
  {
    book,
    chapter,
  }: { book: Pick<PaginatedViewProps['book'], 'pathHash'>; chapter: PaginatedViewProps['chapter'] },
  {
    proseRef,
    stageRef,
    alignedSheet,
    layoutTarget,
    appliedRevisionRef,
    setGeometryRevision,
  }: Pick<
    ColumnState,
    | 'proseRef'
    | 'stageRef'
    | 'alignedSheet'
    | 'layoutTarget'
    | 'appliedRevisionRef'
    | 'setGeometryRevision'
  >,
  captureAnchor: () => ReadingAnchor
) {
  const captureAnchorRef = useRef(captureAnchor);
  captureAnchorRef.current = captureAnchor;
  // Coalesce late image/font measurements and keep the same prose DOM for the chapter.
  useEffect(() => {
    const prose = proseRef.current;
    if (!prose) return;
    let frame = 0;
    let capturedAnchor = false;
    const invalidate = () => {
      if (!frame)
        frame = requestAnimationFrame(() => {
          frame = 0;
          capturedAnchor = false;
          setGeometryRevision((v) => v + 1);
        });
    };
    document.fonts?.addEventListener?.('loadingdone', invalidate);
    const dispose = hydrateChapterImages(prose, book.pathHash, invalidate);
    const disposeExternal = createExternalImageLoader()?.(prose, (_marker, reveal) => {
      if (
        !layoutTarget.current ||
        (!capturedAnchor && getPannedSheetStage(stageRef.current, alignedSheet.current))
      ) {
        const anchor = captureAnchorRef.current();
        capturedAnchor = true;
        layoutTarget.current = {
          kind: 'anchor',
          chapterIndex: anchor.chapterIndex,
          anchor,
          revision: appliedRevisionRef.current,
        };
      }
      reveal();
      invalidate();
    });
    return () => {
      disposeExternal?.();
      dispose();
      document.fonts?.removeEventListener?.('loadingdone', invalidate);
      if (frame) cancelAnimationFrame(frame);
    };
  }, [
    book.pathHash,
    chapter,
    proseRef,
    stageRef,
    alignedSheet,
    layoutTarget,
    appliedRevisionRef,
    setGeometryRevision,
  ]);
}
