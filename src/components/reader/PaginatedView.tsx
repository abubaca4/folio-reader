import { usePaginatedFootnotes } from './paginated/usePaginatedFootnotes';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { isTauri } from '@/platform/env';
import { buildAnchorFromBlock, capturePaginatedAnchor } from '@/reader/anchor';
import { adjacentColumnAnchor, columnTopAnchor } from '@/reader/columnLayout';
import { hydrateChapterImages } from '@/reader/chapterLoader';
import { clampToScreenSize } from '@/reader/scrollChrome';
import { type BookChapterMetrics, computeGlobalPercent } from '@/reader/chapterMetrics';
import {
  isInteractiveOrSelectionTap,
  isTouchOrMobileViewport,
  resolveTapZoneFromPoint,
} from '@/reader/tapZones';
import { useTouchLongPressSelection } from '@/reader/useTouchLongPressSelection';
import type { DocxSheetFlow } from '@/reader/session/docxSheetFlow';
import type { BookMetadata, ChapterRecord, ReadingAnchor } from '@/types/book';
import type { PageTurnAnimation, ReaderLocationUpdate, TapZoneKey } from '@/types/reader';

import { COLUMN_GAP, ColumnViewport } from './documentLayout/ColumnViewport';
import { SheetControls } from './documentLayout/SheetControls';
import { readSheetAnchor, reflowFromTarget } from './paginated/columnOrigin';
import {
  alignSheetStage,
  getPannedSheetStage,
  visibleSheetRect,
} from './paginated/sheetNavigation';
import { resolveColumnTarget, type PaginatedTarget } from './paginated/readerTarget';
import { paginatedLocation } from './paginated/paginatedLocation';
import {
  measureSheetFit,
  sheetTextHeight,
  sheetTextWidth,
  type SheetFit,
} from './documentLayout/sheetGeometry';

export { measureReaderTarget, type PaginatedTarget } from './paginated/readerTarget';

export interface PaginatedViewProps {
  sheet?: boolean;
  sheetFlow?: DocxSheetFlow;
  book: BookMetadata;
  chapter: ChapterRecord;
  metrics: BookChapterMetrics;
  animation: PageTurnAnimation;
  fontSize: number;
  layoutSignature?: string;
  initialTarget: PaginatedTarget;
  turnRequest: { direction: 'prev' | 'next'; seq: number; lines?: number } | null;
  enableTapZones: boolean;
  enableSwipe: boolean;
  enablePinchZoom: boolean;
  onRequestChapter: (targetChapterIndex: number, targetEnd: boolean) => void;
  onLocationChange: (loc: ReaderLocationUpdate) => void;
  onOpenFootnote: (noteId: string) => void;
  onTapZone: (zone: TapZoneKey) => void;
  onFontSizeChange: (nextFontSize: number) => void;
  anchorCaptureRef?: { current: (() => ReadingAnchor | null) | null };
}

export function PaginatedView({
  sheet = false,
  sheetFlow,
  book,
  chapter,
  metrics,
  animation,
  fontSize,
  layoutSignature,
  initialTarget,
  turnRequest,
  enableTapZones,
  enableSwipe,
  enablePinchZoom,
  onRequestChapter,
  onLocationChange,
  onOpenFootnote,
  onTapZone,
  onFontSizeChange,
  anchorCaptureRef,
}: PaginatedViewProps) {
  const stageRef = useRef<HTMLDivElement>(null);
  const viewportRef = useRef<HTMLDivElement>(null);
  const columnsRef = useRef<HTMLDivElement>(null);
  const proseRef = useRef<HTMLDivElement>(null);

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
  const lastWheelTurnAtRef = useRef(0);
  const touchStateRef = useRef<{
    startX: number;
    startY: number;
    startTime: number;
    pinchDist: number | null;
    pinchFont: number;
    dragY: number | null;
  }>({
    startX: 0,
    startY: 0,
    startTime: 0,
    pinchDist: null,
    pinchFont: fontSize,
    dragY: null,
  });
  const justSwipedRef = useRef(false);
  const longPress = useTouchLongPressSelection(stageRef);

  pageIndexRef.current = pageIndex;
  totalPagesRef.current = totalPages;
  layoutRef.current = layout;

  const measureLineHeightPx = useCallback((): number | null => {
    const prose = proseRef.current;
    if (!prose) return null;
    const px = Number.parseFloat(getComputedStyle(prose).lineHeight);
    return Number.isFinite(px) && px > 0 ? Math.max(1, px) : null;
  }, []);

  const computePageCount = useCallback((): number => {
    // The prose box spans its column fragments. An inline end marker can
    // create an empty final column when the last line exactly fills a page.
    const width = (proseRef.current?.getBoundingClientRect().width ?? 0) / layout.scale;
    const stride = layout.pageWidth + COLUMN_GAP;
    return Math.max(1, Math.round((width + COLUMN_GAP) / stride));
  }, [layout.pageWidth, layout.scale]);

  const resetOrigin = useCallback(() => {
    restorePrefix.current?.();
    restorePrefix.current = null;
    setOrigin(null);
  }, []);

  useLayoutEffect(
    () => () => {
      restorePrefix.current?.();
      restorePrefix.current = null;
    },
    [chapter]
  );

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
    [chapter, chapterEnd, computePageCount, resetOrigin, sheet, sheetFlow]
  );

  const measureStage = useCallback(() => {
    const stage = stageRef.current;
    if (!stage) return;
    const rect = stage.getBoundingClientRect();
    const cs = getComputedStyle(stage);
    const padLeft = Number.parseFloat(cs.paddingLeft) || 0;
    const padRight = Number.parseFloat(cs.paddingRight) || 0;
    const padTop = Number.parseFloat(cs.paddingTop) || 0;
    const padBottom = Number.parseFloat(cs.paddingBottom) || 0;
    const padX = padLeft + padRight;
    const padY = padTop + padBottom;
    const fallbackW = Number.isFinite(rect.width) ? rect.width : 640;
    const fallbackH = Number.isFinite(rect.height) ? rect.height : 520;
    const [rawW, rawH] = clampToScreenSize(fallbackW, fallbackH);
    const nextW = sheet ? sheetTextWidth : Math.max(240, Math.floor(rawW - padX));
    const nextH = sheet ? sheetTextHeight : Math.max(180, Math.floor(rawH - padY));
    const scale = sheet
      ? measureSheetFit((stage.clientWidth || rawW) - padX, rawH - padY, fit) * zoom
      : 1;
    lineHeightRef.current = measureLineHeightPx() ?? lineHeightRef.current;
    setLayout((prevLayout) =>
      prevLayout.measured &&
      prevLayout.pageWidth === nextW &&
      prevLayout.pageHeight === nextH &&
      prevLayout.scale === scale
        ? prevLayout
        : { pageWidth: nextW, pageHeight: nextH, scale, measured: true }
    );
  }, [measureLineHeightPx, sheet, fit, zoom]);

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
  }, [measureStage, layoutSignature]);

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

  // Coalesce late image/font measurements without polling or moving the page
  // after ordinary turns. Keep the same prose DOM for the lifetime of a chapter.
  useEffect(() => {
    const prose = proseRef.current;
    if (!prose) return;
    let frame = 0;
    const invalidate = () => {
      if (!frame)
        frame = requestAnimationFrame(() => {
          frame = 0;
          setGeometryRevision((v) => v + 1);
        });
    };
    document.fonts?.addEventListener?.('loadingdone', invalidate);
    const dispose = hydrateChapterImages(prose, book.pathHash, invalidate);
    return () => {
      dispose();
      document.fonts?.removeEventListener?.('loadingdone', invalidate);
      if (frame) cancelAnimationFrame(frame);
    };
  }, [book.pathHash, chapter]);

  const previewFootnotes = usePaginatedFootnotes({
    proseRef,
    columnsRef,
    pathHash: book.pathHash,
    chapter,
    pageIndex,
    layout,
    fontSize,
    origin,
    geometryRevision,
    animateSlide,
  });
  const chapterFraction = useCallback(
    (idx: number, count: number) => {
      const prefix = origin?.progress ?? 0;
      if (count + prefix <= 1) return 0;
      return (idx + prefix) / (count + prefix - 1);
    },
    [origin]
  );

  const captureCurrentAnchor = useCallback((): ReadingAnchor => {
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
  }, [book.format, chapter, metrics, chapterFraction, origin]);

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
  }, [captureCurrentAnchor, chapter.title, chapterFraction, metrics, sheetFlow]);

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
  }, [currentLocation, onLocationChange]);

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
  ]);

  const moveLines = useCallback(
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
    ]
  );

  const turnPage = useCallback(
    (direction: 'prev' | 'next') => {
      const backwards = direction === 'prev';
      const destination = pageIndexRef.current + (backwards ? -1 : 1);
      if (destination < 0 && origin) {
        moveLines(-1, true);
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
      moveLines,
    ]
  );

  const stepLine = moveLines;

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

  const handleStageMouseDown = (e: MouseEvent) => {
    if (e.button !== 0 || isTouchOrMobileViewport() || e.detail < 2) return;
    const target = e.target as HTMLElement | null;
    if (
      target?.closest(
        'a[href], a[data-footnote], button, input, select, textarea, label, [role="button"], [role="link"]'
      )
    ) {
      return;
    }
    const stage = stageRef.current;
    if (!stage) return;
    const rect = stage.getBoundingClientRect();
    const relX = e.clientX - rect.left;
    // Prevent double/triple-click word selection in desktop left/right 30% page-turn zones.
    if (rect.width > 0 && (relX < rect.width * 0.3 || relX > rect.width * 0.7)) {
      e.preventDefault();
    }
  };

  const handleStageClick = (e: MouseEvent) => {
    if (justSwipedRef.current) {
      justSwipedRef.current = false;
      return;
    }
    if (longPress.shouldSuppressTap()) {
      return;
    }
    if (e.button !== 0) return;

    const target = e.target as HTMLElement | null;
    // Priority 1: Footnote link
    const fnLink = target?.closest('a[data-footnote]') as HTMLAnchorElement | null;
    if (fnLink) {
      e.preventDefault();
      e.stopPropagation();
      const rawId = fnLink.getAttribute('data-footnote') ?? '';
      if (rawId) onOpenFootnote(rawId);
      return;
    }

    // Priority 2: Links, interactive UI controls, and active text selection
    if (isInteractiveOrSelectionTap(target)) {
      return;
    }

    const stage = stageRef.current;
    if (!stage) return;
    const rect = stage.getBoundingClientRect();
    const relX = e.clientX - rect.left;
    const relY = e.clientY - rect.top;
    if (relX < 0 || relY < 0 || relX > rect.width || relY > rect.height) return;

    if (!isTouchOrMobileViewport()) {
      // Desktop Paginated mode: left 30% = prev page, right 30% = next page.
      if (relX < rect.width * 0.3) {
        turnPage('prev');
      } else if (relX > rect.width * 0.7) {
        turnPage('next');
      }
      return;
    }

    // Priority 4: Invisible 9-zone tap grid (mobile / touch viewports)
    if (!enableTapZones) return;
    const zone = resolveTapZoneFromPoint(rect, e.clientX, e.clientY);
    if (zone) onTapZone(zone);
  };

  const handleWheel = (e: WheelEvent) => {
    if (e.ctrlKey || e.metaKey) return;
    if (Math.abs(e.deltaX) > Math.abs(e.deltaY) * 1.5) return;

    let delta = e.deltaY;
    if (e.deltaMode === 1) delta *= 16;
    else if (e.deltaMode === 2) delta *= 400;

    if (!Number.isFinite(delta) || Math.abs(delta) < 18) {
      return;
    }

    e.preventDefault();
    const now = Date.now();
    // Alt+wheel scrolls by whole lines instead of turning pages.
    if (e.altKey && !sheet) {
      if (now - lastWheelTurnAtRef.current < 120) return;
      lastWheelTurnAtRef.current = now;
      stepLine(delta > 0 ? 1 : -1);
      return;
    }
    if (now - lastWheelTurnAtRef.current < 280) {
      return;
    }
    lastWheelTurnAtRef.current = now;
    turnPage(delta > 0 ? 'next' : 'prev');
  };

  const handleTouchStart = (e: TouchEvent) => {
    longPress.handleTouchStart(e);
    const pinchActive = enablePinchZoom && isTauri();
    if (e.touches.length === 2 && pinchActive) {
      const t0 = e.touches[0]!;
      const t1 = e.touches[1]!;
      touchStateRef.current.pinchDist = Math.hypot(
        t1.clientX - t0.clientX,
        t1.clientY - t0.clientY
      );
      touchStateRef.current.pinchFont = fontSize;
      return;
    }
    if (e.touches.length === 1) {
      const t0 = e.touches[0]!;
      touchStateRef.current.startX = t0.clientX;
      touchStateRef.current.startY = t0.clientY;
      touchStateRef.current.startTime = Date.now();
      touchStateRef.current.pinchDist = null;
      touchStateRef.current.dragY = t0.clientY;
    }
  };

  const handleTouchMove = (e: TouchEvent) => {
    longPress.handleTouchMove(e);
    if (sheet) return;
    // Vertical drag scrolls by whole lines (consumed in lineHeight steps
    // from the drag anchor); horizontal swipes still turn pages on end.
    if (
      e.touches.length === 1 &&
      touchStateRef.current.pinchDist === null &&
      touchStateRef.current.dragY !== null
    ) {
      const t0 = e.touches[0]!;
      const dx = t0.clientX - touchStateRef.current.startX;
      const anchorY = touchStateRef.current.dragY;
      const dy = anchorY - t0.clientY;
      if (Math.abs(dy) > Math.abs(dx) * 1.2) {
        const lh = measureLineHeightPx() ?? lineHeightRef.current;
        const steps = Math.trunc(dy / lh);
        if (steps !== 0) {
          stepLine(steps);
          touchStateRef.current.dragY = anchorY - steps * lh;
          justSwipedRef.current = true;
          window.setTimeout(() => {
            justSwipedRef.current = false;
          }, 300);
        }
      }
    }
    if (e.touches.length === 2 && enablePinchZoom && isTauri() && touchStateRef.current.pinchDist) {
      const t0 = e.touches[0]!;
      const t1 = e.touches[1]!;
      const dist = Math.hypot(t1.clientX - t0.clientX, t1.clientY - t0.clientY);
      const ratio = dist / touchStateRef.current.pinchDist;
      if (Math.abs(ratio - 1) > 0.08) {
        const next = Math.round(touchStateRef.current.pinchFont * ratio);
        if (next !== fontSize) {
          onFontSizeChange(next);
        }
      }
    }
  };

  const handleTouchEnd = (e: TouchEvent) => {
    longPress.handleTouchEnd();
    if (longPress.shouldSuppressTap()) {
      touchStateRef.current.pinchDist = null;
      return;
    }
    if (touchStateRef.current.pinchDist !== null) {
      touchStateRef.current.pinchDist = null;
      return;
    }
    if (!enableSwipe || canPanSheet || e.changedTouches.length !== 1) return;
    const t0 = e.changedTouches[0]!;
    const dx = t0.clientX - touchStateRef.current.startX;
    const dy = t0.clientY - touchStateRef.current.startY;
    const dt = Date.now() - touchStateRef.current.startTime;

    if (Math.abs(dx) > 48 && Math.abs(dx) > Math.abs(dy) * 1.35 && dt < 650) {
      const sel = window.getSelection();
      if (sel && !sel.isCollapsed && sel.toString().trim().length > 0) {
        return;
      }
      justSwipedRef.current = true;
      window.setTimeout(() => {
        justSwipedRef.current = false;
      }, 300);
      turnPage(dx < 0 ? 'next' : 'prev');
    }
  };

  useLayoutEffect(() => {
    if (fadeKey && animation === 'fade') {
      viewportRef.current?.animate?.([{ opacity: 0.28 }, { opacity: 1 }], {
        duration: 380,
        easing: 'ease-out',
      });
    }
  }, [fadeKey, animation]);

  return (
    <div class="paginated-shell" data-testid="paginated-reader">
      <div
        ref={stageRef}
        class={`paginated-stage reader-touch-selectable ${sheet ? 'document-sheet-stage' : ''} ${longPress.selectionActive ? 'touch-selection-active' : ''}`}
        onMouseDown={handleStageMouseDown}
        onClick={handleStageClick}
        onWheel={canPanSheet ? undefined : handleWheel}
        onTouchStart={handleTouchStart}
        onTouchMove={handleTouchMove}
        onTouchEnd={handleTouchEnd}
        onTouchCancel={longPress.handleTouchEnd}
      >
        <ColumnViewport
          viewportRef={viewportRef}
          columnsRef={columnsRef}
          proseRef={proseRef}
          html={chapter.html}
          layout={layout}
          fontSize={fontSize}
          pageIndex={pageIndex}
          animation={animation}
          animateSlide={animateSlide}
          coverTurn={coverTurn}
          onTransitionEnd={() => setAnimateSlide(false)}
          onCoverEnd={() => setCoverTurn(null)}
          sheet={sheet}
        />
      </div>

      {sheet && (
        <SheetControls
          fit={fit}
          onFit={(next) => {
            setFit(next);
            setZoom(1);
          }}
          zoom={zoom}
          onZoom={(next) => {
            setFit('width');
            setZoom(next);
          }}
          onTurn={turnPage}
          position={[pageIndex + 1, totalPages]}
          atStart={chapter.chapterIndex === 0 && pageIndex === 0}
          atEnd={chapterEnd === book.chapterCount && pageIndex === totalPages - 1}
        />
      )}

      {previewFootnotes.length > 0 && (
        <div class="paginated-footnote-preview" data-testid="paginated-footnote-preview">
          {previewFootnotes.map((fn) => (
            <button
              key={fn.id}
              type="button"
              class="paginated-footnote-item"
              onClick={(e) => {
                e.stopPropagation();
                onOpenFootnote(fn.id);
              }}
            >
              <span class="paginated-footnote-badge">{fn.label}</span>
              <span class="paginated-footnote-snippet">{fn.previewText}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
