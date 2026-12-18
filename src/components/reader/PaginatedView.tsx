import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { useI18n } from '@/i18n';
import { isTauri } from '@/platform/env';
import {
  buildAnchorFromBlock,
  capturePaginatedAnchor,
  measureAnchorRect,
  resolveAnchorInContainer,
} from '@/reader/anchor';
import { adjacentColumnAnchor, columnTopAnchor, startColumnsAt } from '@/reader/columnLayout';
import { hydrateChapterImages } from '@/reader/chapterLoader';
import { clampToScreenSize } from '@/reader/scrollChrome';
import {
  type BookChapterMetrics,
  computeGlobalPercent,
  getChapterVirtualPage,
} from '@/reader/chapterMetrics';
import {
  isInteractiveOrSelectionTap,
  isTouchOrMobileViewport,
  resolveTapZoneFromPoint,
} from '@/reader/tapZones';
import { useTouchLongPressSelection } from '@/reader/useTouchLongPressSelection';
import { getFootnote } from '@/storage';
import type { BookMetadata, ChapterRecord, FootnoteRecord, ReadingAnchor } from '@/types/book';
import type { PageTurnAnimation, ReaderLocationUpdate, TapZoneKey } from '@/types/reader';

const COLUMN_GAP = 32;

export interface PaginatedTarget {
  kind: 'start' | 'end' | 'fraction' | 'anchor' | 'fragment';
  anchorId?: string;
  chapterIndex: number;
  fraction?: number;
  anchor?: ReadingAnchor;
  fromModeSwitch?: boolean;
  revision: number;
}

export function measureReaderTarget(
  container: HTMLElement,
  target: PaginatedTarget
): DOMRect | null {
  if (target.kind === 'anchor' && target.anchor) {
    return measureAnchorRect(resolveAnchorInContainer(container, target.anchor));
  }
  // For a section spanning columns, use its first box instead of the union.
  return fragmentElement(container, target)?.getClientRects()[0] ?? null;
}

function fragmentElement(container: HTMLElement, target: PaginatedTarget) {
  if (target.kind !== 'fragment' || !target.anchorId) return null;
  let id = target.anchorId;
  try {
    id = decodeURIComponent(id);
  } catch {
    // Some books use a literal percent sign in their IDs.
  }
  return container.querySelector<HTMLElement>(`#${CSS.escape(id)}`);
}

function fragmentLocation(element: HTMLElement) {
  const blockEl =
    element.closest<HTMLElement>('[data-block]') ??
    element.querySelector<HTMLElement>('[data-block]');
  if (!blockEl) return null;
  if (!blockEl.contains(element) || blockEl === element) return { blockEl, charOffset: 0 };
  const prefix = document.createRange();
  prefix.selectNodeContents(blockEl);
  prefix.setEndBefore(element);
  return { blockEl, charOffset: prefix.toString().length };
}

export interface PaginatedViewProps {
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

interface PreviewFootnoteItem {
  id: string;
  label: string;
  previewText: string;
}

function stripHtmlTags(html: string): string {
  return html
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function PaginatedView({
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
  const { t } = useI18n();
  const stageRef = useRef<HTMLDivElement>(null);
  const viewportRef = useRef<HTMLDivElement>(null);
  const columnsRef = useRef<HTMLDivElement>(null);
  const proseRef = useRef<HTMLDivElement>(null);

  const [layout, setLayout] = useState({ pageWidth: 640, pageHeight: 520, measured: false });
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
  const [totalPages, setTotalPages] = useState(1);
  const [animateSlide, setAnimateSlide] = useState(false);
  const slideFromNextColumn = useRef(false);
  const [fadeKey, setFadeKey] = useState(0);
  const [coverTurn, setCoverTurn] = useState<{ dir: 'prev' | 'next'; seq: number } | null>(null);
  const [previewFootnotes, setPreviewFootnotes] = useState<PreviewFootnoteItem[]>([]);

  const pageIndexRef = useRef(0);
  const lastAnchorRef = useRef<ReadingAnchor | null>(null);
  const lineHeightRef = useRef(Math.max(1, fontSize * 1.55));
  const layoutRef = useRef(layout);
  const totalPagesRef = useRef(1);
  const appliedRevisionRef = useRef(-1);
  const lastWheelTurnAtRef = useRef(0);
  const latchedPreviewKeyRef = useRef('');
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
    const width = proseRef.current?.getBoundingClientRect().width ?? 0;
    const stride = layout.pageWidth + COLUMN_GAP;
    return Math.max(1, Math.round((width + COLUMN_GAP) / stride));
  }, [layout.pageWidth]);

  // Resolves an anchor target to (pageIndex, within-page line offset) in
  // the CURRENT column layout: the anchor line's column and its offset
  // from that column's top. Both coordinates are transform-independent
  // (relative to the columns box), so this is the sync mechanism used for
  // mode switches and fullscreen/resize preservation.
  const resolveAnchorPosition = useCallback((target: PaginatedTarget) => {
    const prose = proseRef.current;
    const cols = columnsRef.current;
    if (!prose || !cols) return null;
    const resolved = target.anchor ? resolveAnchorInContainer(prose, target.anchor) : null;
    const fragment = fragmentElement(prose, target);
    const rect = resolved ? measureAnchorRect(resolved) : fragment?.getClientRects()[0];
    if (!rect) return null;
    const colsRect = cols.getBoundingClientRect();
    const curLayout = layoutRef.current;
    const stride = curLayout.pageWidth + COLUMN_GAP;
    const page = Math.max(0, Math.floor((rect.left - colsRect.left + 2) / stride));
    const offsetPx = Math.max(
      0,
      Math.min(Math.max(0, curLayout.pageHeight - 1), rect.top - colsRect.top)
    );
    return { page, offsetPx, location: fragment ? fragmentLocation(fragment) : resolved };
  }, []);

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
      resetOrigin();
      setAnimateSlide(false);
      const prose = proseRef.current;
      let count = computePageCount();
      let page = 0;
      if (target.kind === 'end') page = count - 1;
      else if (target.kind === 'fraction') {
        page = Math.round(Math.max(0, Math.min(1, target.fraction ?? 0)) * (count - 1));
      } else if (target.kind === 'anchor' || target.kind === 'fragment') {
        const resolved = resolveAnchorPosition(target);
        page = Math.min(count - 1, resolved?.page ?? 0);
        if (
          prose &&
          resolved?.location &&
          (resolved.offsetPx > lineHeightRef.current / 2 || (target.anchor?.charOffset ?? 0) > 0)
        ) {
          const { blockEl, charOffset } = resolved.location;
          if (blockEl && (charOffset > 0 || blockEl !== prose.querySelector('[data-block]'))) {
            const anchor = buildAnchorFromBlock(
              chapter,
              blockEl,
              charOffset,
              target.anchor?.globalPercent ?? 0
            );
            restorePrefix.current = startColumnsAt(prose, blockEl, charOffset);
            const progress =
              page +
              (resolved.offsetPx > lineHeightRef.current / 2
                ? resolved.offsetPx / layoutRef.current.pageHeight
                : 0);
            setOrigin({ page, progress, anchor });
            page = 0;
            count = computePageCount();
          }
        }
      }
      setPageIndex(page);
      pageIndexRef.current = page;
      setTotalPages(count);
      totalPagesRef.current = count;
    },
    [chapter, computePageCount, resetOrigin, resolveAnchorPosition]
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
    const nextW = Math.max(240, Math.floor(rawW - padX));
    const nextH = Math.max(180, Math.floor(rawH - padY));
    lineHeightRef.current = measureLineHeightPx() ?? lineHeightRef.current;
    setLayout((prevLayout) =>
      prevLayout.measured && prevLayout.pageWidth === nextW && prevLayout.pageHeight === nextH
        ? prevLayout
        : { pageWidth: nextW, pageHeight: nextH, measured: true }
    );
  }, [measureLineHeightPx]);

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
    if (!layout.measured || initialTarget.chapterIndex !== chapter.chapterIndex) return;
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
      anchor && anchor.chapterIndex === chapter.chapterIndex
        ? { ...initialTarget, kind: 'anchor', anchor }
        : initialTarget
    );
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- Revision identifies navigation. A fresh prop object must not reset an in-progress page turn.
  }, [
    chapter,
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

  // Detect footnotes visible on the current page for the bottom preview bar (Paginated Mode ONLY).
  useEffect(() => {
    const prose = proseRef.current;
    const cols = columnsRef.current;
    if (!prose || !cols) {
      setPreviewFootnotes([]);
      return;
    }

    // Removing the preview changes the page height. Wait for the destination
    // anchor first so resizing cannot take us back to the page we just left.
    if (animateSlide && cols.getAnimations?.().some((a) => a.playState === 'running')) return;

    const previewKey = `${chapter.chapterIndex}:${origin?.anchor.blockIndex}:${origin?.anchor.charOffset}:${pageIndex}:${layout.pageWidth}:${layout.pageHeight}:${fontSize}`;
    const stride = layout.pageWidth + COLUMN_GAP;
    const colsRect = cols.getBoundingClientRect();
    const links = prose.querySelectorAll<HTMLAnchorElement>('a[data-footnote]');
    const visibleIds: Array<{ id: string; label: string }> = [];
    const seen = new Set<string>();

    links.forEach((link) => {
      const rects = link.getClientRects();
      const firstRect = rects[0] ?? link.getBoundingClientRect();
      if (!rects.length && link.closest('[hidden]')) return;
      if (!firstRect || (firstRect.width === 0 && firstRect.height === 0)) return;
      const colIdx = Math.floor((firstRect.left - colsRect.left + 2) / stride);
      if (colIdx === pageIndex) {
        const rawId = link.getAttribute('data-footnote') ?? '';
        if (rawId && !seen.has(rawId)) {
          seen.add(rawId);
          visibleIds.push({
            id: rawId,
            label: (link.textContent ?? '').trim() || rawId,
          });
        }
      }
    });

    if (visibleIds.length === 0) {
      // If we already latched footnotes for this exact page/width (to avoid layout oscillation
      // if the preview strip nudged a bottom-line ref onto page+1), keep it until page changes.
      if (latchedPreviewKeyRef.current === previewKey) {
        return;
      }
      setPreviewFootnotes([]);
      return;
    }

    latchedPreviewKeyRef.current = previewKey;
    let active = true;
    void (async () => {
      const items: PreviewFootnoteItem[] = [];
      for (const entry of visibleIds.slice(0, 3)) {
        const hashFrag = entry.id.includes('#') ? (entry.id.split('#')[1] ?? entry.id) : entry.id;
        const rec: FootnoteRecord | undefined =
          (await getFootnote(book.pathHash, entry.id)) ??
          (await getFootnote(book.pathHash, hashFrag));
        if (!active) return;
        const text = rec ? stripHtmlTags(rec.html) : '';
        if (text) {
          items.push({
            id: entry.id,
            label: rec?.title || entry.label,
            previewText: text,
          });
        }
      }
      if (active) {
        setPreviewFootnotes(items);
      }
    })();

    return () => {
      active = false;
    };
  }, [
    book.pathHash,
    chapter,
    pageIndex,
    layout.pageWidth,
    layout.pageHeight,
    fontSize,
    origin,
    geometryRevision,
    animateSlide,
  ]);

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
        const rect = viewport.getBoundingClientRect();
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

  useLayoutEffect(() => {
    if (!anchorCaptureRef) return;
    anchorCaptureRef.current = captureCurrentAnchor;
    return () => {
      if (anchorCaptureRef.current === captureCurrentAnchor) {
        anchorCaptureRef.current = null;
      }
    };
  }, [anchorCaptureRef, captureCurrentAnchor]);

  const emitCurrentLocation = useCallback(() => {
    // Mid-slide-animation rects are interpolated: capturing an anchor
    // from them stores a line from the wrong page (the next resize /
    // fullscreen snapshot then lands there — position walks away per
    // toggle). The transitionend handler re-emits once settled.
    const colsEl = columnsRef.current;
    if (colsEl && typeof colsEl.getAnimations === 'function') {
      if (colsEl.getAnimations().some((a) => a.playState === 'running')) return;
    }
    const count = Math.max(1, totalPagesRef.current);
    const idx = Math.min(pageIndexRef.current, count - 1);
    const fraction = chapterFraction(idx, count);
    const anchor = captureCurrentAnchor();
    lastAnchorRef.current = anchor;
    // Report virtual pages (chapter weight / charsPerPage), like the
    // overall status bar and both scroll modes — not the number of
    // rendered columns, which depends on layout and the hidden prefix.
    const virtualPage = getChapterVirtualPage(metrics, chapter.chapterIndex, fraction);

    onLocationChange({
      chapterIndex: chapter.chapterIndex,
      chapterTitle: chapter.title,
      chapterFraction: fraction,
      globalPercent: anchor.globalPercent,
      pageInChapter: virtualPage.page,
      totalPagesInChapter: virtualPage.total,
      anchor,
    });
  }, [captureCurrentAnchor, chapter, metrics, onLocationChange, chapterFraction]);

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
  }, [layout, pageIndex, origin, totalPages, emitCurrentLocation, animateSlide, geometryRevision]);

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
        const index = chapter.chapterIndex + (backwards ? -1 : 1);
        if (index >= 0 && index < book.chapterCount) onRequestChapter(index, backwards);
        return;
      } else {
        layoutTarget.current = null;
        setPageIndex(destination);
      }
      setAnimateSlide(animation === 'slide');
      if (animation === 'fade') setFadeKey((k) => k + 1);
      if (animation === 'cover') {
        setCoverTurn((prev) => ({ dir: direction, seq: (prev?.seq ?? 0) + 1 }));
      }
    },
    [animation, book.chapterCount, chapter.chapterIndex, onRequestChapter, origin, moveLines]
  );

  const stepLine = moveLines;

  // Handle imperative page turn requests (keyboard shortcuts / toolbar / tap zones).
  const handledTurnSeqRef = useRef(turnRequest?.seq ?? 0);
  useEffect(() => {
    if (!turnRequest || turnRequest.seq === handledTurnSeqRef.current) return;
    handledTurnSeqRef.current = turnRequest.seq;
    if (turnRequest.lines) {
      stepLine(turnRequest.direction === 'next' ? turnRequest.lines : -turnRequest.lines);
    } else {
      turnPage(turnRequest.direction);
    }
  }, [stepLine, turnRequest, turnPage]);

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
    if (e.altKey) {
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
    if (!enableSwipe || e.changedTouches.length !== 1) return;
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

  const stride = layout.pageWidth + COLUMN_GAP;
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
        class={`paginated-stage reader-touch-selectable ${longPress.selectionActive ? 'touch-selection-active' : ''}`}
        onMouseDown={handleStageMouseDown}
        onClick={handleStageClick}
        onWheel={handleWheel}
        onTouchStart={handleTouchStart}
        onTouchMove={handleTouchMove}
        onTouchEnd={handleTouchEnd}
        onTouchCancel={longPress.handleTouchEnd}
      >
        <div
          ref={viewportRef}
          class="paginated-viewport"
          data-testid="paginated-viewport"
          style={{
            width: `${layout.pageWidth}px`,
            height: `${layout.pageHeight}px`,
            '--paginated-col-height': `${layout.pageHeight}px`,
            '--reader-font-size': `${fontSize}px`,
          }}
        >
          <div
            ref={columnsRef}
            class={`paginated-columns ${animateSlide && animation === 'slide' ? 'paginated-slide-transition' : ''}`}
            data-testid="paginated-columns"
            onTransitionEnd={(e) => {
              if (e.target === e.currentTarget && e.propertyName === 'transform') {
                setAnimateSlide(false);
              }
            }}
            style={{
              width: `${layout.pageWidth}px`,
              height: `${layout.pageHeight}px`,
              columnWidth: `${layout.pageWidth}px`,
              columnGap: `${COLUMN_GAP}px`,
              transform: `translate3d(-${pageIndex * stride}px, 0px, 0)`,
            }}
          >
            <div
              ref={proseRef}
              class="reader-prose paginated-prose"
              data-testid="reader-chapter-content"
              dangerouslySetInnerHTML={{
                __html: chapter.html || `<p data-block="0">${t('reader.emptyChapter')}</p>`,
              }}
            />
          </div>

          {animation === 'cover' && coverTurn && (
            <div
              key={`cover-${coverTurn.seq}`}
              class={`paginated-cover-flap paginated-cover-flap-${coverTurn.dir}`}
              data-testid="paginated-cover-flap"
              aria-hidden="true"
              onAnimationEnd={() => setCoverTurn(null)}
            />
          )}
        </div>
      </div>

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
