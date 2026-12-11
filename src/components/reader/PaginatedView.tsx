import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { useI18n } from '@/i18n';
import { isTauri } from '@/platform/env';
import {
  buildAnchorFromBlock,
  capturePaginatedAnchor,
  measureAnchorRect,
  resolveAnchorInContainer,
} from '@/reader/anchor';
import { hydrateChapterImages } from '@/reader/chapterLoader';
import { clampToScreenSize } from '@/reader/scrollChrome';
import { type BookChapterMetrics, computeGlobalPercent } from '@/reader/chapterMetrics';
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
  revision: number;
}

export function measureReaderTarget(container: HTMLElement, target: PaginatedTarget): DOMRect | null {
  if (target.kind === 'anchor' && target.anchor) {
    return measureAnchorRect(resolveAnchorInContainer(container, target.anchor));
  }
  if (target.kind !== 'fragment' || !target.anchorId) return null;
  let id = target.anchorId;
  try {
    id = decodeURIComponent(id);
  } catch {
    // Some books use a literal percent sign in their IDs.
  }
  const element = container.querySelector(`#${CSS.escape(id)}`);
  // For a section spanning columns, use its first box rather than the union of all boxes.
  return element?.getClientRects()[0] ?? null;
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
  return html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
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
  const sentinelRef = useRef<HTMLSpanElement>(null);

  const [layout, setLayout] = useState({ pageWidth: 640, pageHeight: 520, measured: false });
  const [pageIndex, setPageIndex] = useState(0);
  // Whole-line vertical offset within the current column page (line
  // stepping): position is (pageIndex, lineOffsetPx), so fullscreen and
  // resize transitions can preserve the absolute first line exactly.
  const [lineOffsetPx, setLineOffsetPxState] = useState(0);
  const [totalPages, setTotalPages] = useState(1);
  const [animateSlide, setAnimateSlide] = useState(false);
  const [fadeKey, setFadeKey] = useState(0);
  const [coverTurn, setCoverTurn] = useState<{ dir: 'prev' | 'next'; seq: number } | null>(null);
  const [previewFootnotes, setPreviewFootnotes] = useState<PreviewFootnoteItem[]>([]);

  const pageIndexRef = useRef(0);
  const lineOffsetRef = useRef(0);
  const lastAnchorRef = useRef<ReadingAnchor | null>(null);
  const lineHeightRef = useRef(Math.max(1, fontSize * 1.55));
  const layoutRef = useRef(layout);
  const chapterIndexRef = useRef(chapter.chapterIndex);
  const captureAnchorRef = useRef<(() => ReadingAnchor) | null>(null);
  const layoutSnapshotRef = useRef<{
    anchor: ReadingAnchor | null;
    chapterIndex: number;
  } | null>(null);
  const forcedBreakRef = useRef<number | null>(null);
  const layoutSettleTimerRef = useRef<number | null>(null);
  const totalPagesRef = useRef(1);
  const appliedRevisionRef = useRef(-1);
  const pendingAnchorRef = useRef<PaginatedTarget | null>(null);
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
  chapterIndexRef.current = chapter.chapterIndex;

  const setLineOffset = useCallback((px: number) => {
    const clamped = Math.max(0, px);
    lineOffsetRef.current = clamped;
    setLineOffsetPxState(clamped);
  }, []);

  const measureLineHeightPx = useCallback((): number | null => {
    const prose = proseRef.current;
    if (!prose) return null;
    const px = Number.parseFloat(getComputedStyle(prose).lineHeight);
    return Number.isFinite(px) && px > 0 ? Math.max(1, px) : null;
  }, []);

  const computePageCount = useCallback((): number => {
    const cols = columnsRef.current;
    const sentinel = sentinelRef.current;
    if (!cols) return 1;
    const stride = Math.max(1, layout.pageWidth + COLUMN_GAP);
    let fromSentinel = 1;
    if (sentinel) {
      const colsRect = cols.getBoundingClientRect();
      const sentRect = sentinel.getBoundingClientRect();
      const relX = sentRect.left - colsRect.left;
      if (Number.isFinite(relX) && relX >= 0) {
        fromSentinel = Math.max(1, Math.floor(relX / stride) + 1);
      }
    }
    const scrollW = Number.isFinite(cols.scrollWidth) ? cols.scrollWidth : 0;
    const fromScroll = Math.max(1, Math.round((scrollW + COLUMN_GAP - 4) / stride));
    return Math.max(fromSentinel, fromScroll);
  }, [layout.pageWidth]);

  // Resolves an anchor target to (pageIndex, within-page line offset) in
  // the CURRENT column layout: the anchor line's column and its offset
  // from that column's top. Both coordinates are transform-independent
  // (relative to the columns box), so this is the sync mechanism used for
  // mode switches and fullscreen/resize preservation.
  const resolveAnchorPosition = useCallback(
    (target: PaginatedTarget): { page: number; offsetPx: number } | null => {
      const prose = proseRef.current;
      const cols = columnsRef.current;
      if (!prose || !cols) return null;
      const rect = measureReaderTarget(prose, target);
      if (!rect) return null;
      const colsRect = cols.getBoundingClientRect();
      // Read layout from the ref, not state closure: settle-timer
      // callbacks captured at an earlier render would otherwise resolve
      // against the pre-measure default page size (640) and land a page
      // early on reopen.
      const curLayout = layoutRef.current;
      const stride = curLayout.pageWidth + COLUMN_GAP;
      const page = Math.max(0, Math.floor((rect.left - colsRect.left + 2) / stride));
      const offsetPx = Math.max(0, Math.min(Math.max(0, curLayout.pageHeight - 1), rect.top - colsRect.top));
      return { page, offsetPx };
    },
    []
  );

  const cancelLayoutSnapshot = useCallback(() => {
    layoutSnapshotRef.current = null;
    if (layoutSettleTimerRef.current !== null) {
      window.clearTimeout(layoutSettleTimerRef.current);
      layoutSettleTimerRef.current = null;
    }
  }, []);

  // Force a column break before the anchor block so the browser
  // re-forms columns FROM the anchor line: the anchor page then starts
  // at the anchor block and fills the full height below it with the
  // following lines (the AlReader fullscreen behavior). Without this,
  // preserving the anchor's within-column offset after a shrink leaves
  // the page mostly empty (only the old column remainder shows), and
  // canonical landing puts the anchor mid-page.
  const applyForcedBreak = useCallback((blockIndex: number | null) => {
    const prose = proseRef.current;
    if (!prose) return;
    if (forcedBreakRef.current !== null) {
      const prev = prose.querySelector<HTMLElement>(`[data-block="${forcedBreakRef.current}"]`);
      if (prev) prev.style.breakBefore = '';
      forcedBreakRef.current = null;
    }
    if (blockIndex !== null && blockIndex > 0) {
      const el = prose.querySelector<HTMLElement>(`[data-block="${blockIndex}"]`);
      if (el) {
        el.style.breakBefore = 'column';
        forcedBreakRef.current = blockIndex;
      }
    }
    // Force reflow so subsequent rects reflect the new breaks.
    void prose.offsetHeight;
  }, []);

  // Applies the pre-transition anchor snapshot once the stage size has
  // settled: break columns at the anchor block, then land on its page
  // with its exact within-block line offset — the page is full, the
  // anchor line stays at the top, and fullscreen entry/exit coincide.
  // A pending initial-navigation anchor outranks the snapshot: the
  // snapshot's emit-based anchor may describe the wrong (pre-resolve)
  // page landed with the default layout.
  const applyLayoutSnapshot = useCallback(() => {
    const snap = layoutSnapshotRef.current;
    layoutSnapshotRef.current = null;
    if (!snap || snap.chapterIndex !== chapter.chapterIndex) return;
    const anchor = pendingAnchorRef.current?.anchor ?? snap.anchor ?? lastAnchorRef.current;
    if (!anchor) return;
    applyForcedBreak(anchor.blockIndex);
    const resolved = resolveAnchorPosition({
      kind: 'anchor',
      anchor,
      chapterIndex: chapter.chapterIndex,
      revision: appliedRevisionRef.current,
    });
    if (resolved) {
      const count = computePageCount();
      setTotalPages(count);
      totalPagesRef.current = count;
      setPageIndex(Math.min(Math.max(0, count - 1), resolved.page));
      setLineOffset(resolved.offsetPx);
    }
  }, [applyForcedBreak, chapter.chapterIndex, computePageCount, resolveAnchorPosition, setLineOffset]);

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
    const prev = layoutRef.current;
    const nextLineHeight = measureLineHeightPx() ?? lineHeightRef.current;
    const dimsChanged = prev.measured && (nextW !== prev.pageWidth || nextH !== prev.pageHeight);
    const lineHeightChanged = nextLineHeight !== lineHeightRef.current;
    if (dimsChanged || lineHeightChanged) {
      // Capture the pre-transition anchor once (settled emit anchor
      // preferred: a fresh capture here runs after the resize layout
      // committed, where the viewport top has already moved), then
      // re-resolve it a single time after the size settles.
      if (!layoutSnapshotRef.current) {
        layoutSnapshotRef.current = {
          anchor: lastAnchorRef.current ?? captureAnchorRef.current?.() ?? null,
          chapterIndex: chapterIndexRef.current,
        };
      }
      if (layoutSettleTimerRef.current !== null) {
        window.clearTimeout(layoutSettleTimerRef.current);
      }
      layoutSettleTimerRef.current = window.setTimeout(() => {
        layoutSettleTimerRef.current = null;
        applyLayoutSnapshot();
      }, 180);
    } else if (layoutSnapshotRef.current) {
      // Snapshot already pending: restart its settle timer with the
      // CURRENT applyLayoutSnapshot closure (layout may have been
      // re-measured since the timer was set).
      if (layoutSettleTimerRef.current !== null) {
        window.clearTimeout(layoutSettleTimerRef.current);
      }
      layoutSettleTimerRef.current = window.setTimeout(() => {
        layoutSettleTimerRef.current = null;
        applyLayoutSnapshot();
      }, 180);
    }
    lineHeightRef.current = nextLineHeight;
    setLayout((prevLayout) =>
      prevLayout.measured && prevLayout.pageWidth === nextW && prevLayout.pageHeight === nextH
        ? prevLayout
        : { pageWidth: nextW, pageHeight: nextH, measured: true }
    );
  }, [applyLayoutSnapshot, measureLineHeightPx]);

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

  useEffect(() => {
    return () => cancelLayoutSnapshot();
  }, [cancelLayoutSnapshot]);

  // A forced break belongs to the chapter layout it was applied in; a
  // new chapter renders fresh DOM without it.
  useEffect(() => {
    forcedBreakRef.current = null;
  }, [chapter.chapterIndex]);

  // Measure pages & apply target position when chapter, layout, font size, or navigation target changes.
  useLayoutEffect(() => {
    const count = computePageCount();
    setTotalPages(count);
    totalPagesRef.current = count;

    if (!layout.measured) {
      return;
    }

    let nextPage = Math.min(pageIndexRef.current, count - 1);
    let nextOffset = Math.min(lineOffsetRef.current, Math.max(0, layout.pageHeight - 1));
    if (
      initialTarget.chapterIndex === chapter.chapterIndex &&
      appliedRevisionRef.current !== initialTarget.revision
    ) {
      appliedRevisionRef.current = initialTarget.revision;
      setAnimateSlide(false);
      if (initialTarget.kind === 'end') {
        pendingAnchorRef.current = null;
        nextPage = Math.max(0, count - 1);
        nextOffset = 0;
      } else if (initialTarget.kind === 'fraction') {
        pendingAnchorRef.current = null;
        const frac = Math.max(0, Math.min(1, initialTarget.fraction ?? 0));
        nextPage = count <= 1 ? 0 : Math.min(count - 1, Math.round(frac * (count - 1)));
        nextOffset = 0;
      } else if (initialTarget.kind === 'anchor' || initialTarget.kind === 'fragment') {
        pendingAnchorRef.current = initialTarget;
        const resolved = resolveAnchorPosition(initialTarget);
        nextPage = resolved !== null ? Math.min(count - 1, resolved.page) : 0;
        nextOffset = resolved !== null ? resolved.offsetPx : 0;
      } else {
        pendingAnchorRef.current = null;
        nextPage = 0;
        nextOffset = 0;
      }
    } else if (
      pendingAnchorRef.current &&
      pendingAnchorRef.current.revision === initialTarget.revision &&
      initialTarget.chapterIndex === chapter.chapterIndex
    ) {
      // Re-resolve anchor if stage height/width settled (e.g., ResizeObserver or footnote preview bar)
      // before any manual page turn occurred.
      const resolved = resolveAnchorPosition(pendingAnchorRef.current);
      if (resolved !== null) {
        nextPage = Math.min(count - 1, resolved.page);
        nextOffset = resolved.offsetPx;
      }
    }

    setPageIndex(nextPage);
    pageIndexRef.current = nextPage;
    setLineOffset(nextOffset);
  }, [chapter, layout.measured, layout.pageWidth, layout.pageHeight, fontSize, layoutSignature, initialTarget, computePageCount, resolveAnchorPosition, setLineOffset]);

  // Hydrate inline images and re-measure totalPages once images finish loading.
  useEffect(() => {
    const prose = proseRef.current;
    if (!prose) return;
    return hydrateChapterImages(prose, book.pathHash, () => {
      const count = computePageCount();
      setTotalPages(count);
      totalPagesRef.current = count;
      if (pageIndexRef.current >= count) {
        setPageIndex(Math.max(0, count - 1));
      }
    });
  }, [book.pathHash, chapter, computePageCount]);

  // Detect footnotes visible on the current page for the bottom preview bar (Paginated Mode ONLY).
  useEffect(() => {
    const prose = proseRef.current;
    const cols = columnsRef.current;
    if (!prose || !cols) {
      setPreviewFootnotes([]);
      return;
    }

    const previewKey = `${chapter.chapterIndex}:${pageIndex}:${layout.pageWidth}:${layout.pageHeight}:${fontSize}`;
    const stride = layout.pageWidth + COLUMN_GAP;
    const colsRect = cols.getBoundingClientRect();
    const links = prose.querySelectorAll<HTMLAnchorElement>('a[data-footnote]');
    const visibleIds: Array<{ id: string; label: string }> = [];
    const seen = new Set<string>();

    links.forEach((link) => {
      const rects = link.getClientRects();
      const firstRect = rects[0] ?? link.getBoundingClientRect();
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
        const hashFrag = entry.id.includes('#') ? entry.id.split('#')[1] ?? entry.id : entry.id;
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
  }, [book.pathHash, chapter, pageIndex, layout.pageWidth, layout.pageHeight, fontSize]);

  const captureCurrentAnchor = useCallback((): ReadingAnchor => {
    const prose = proseRef.current;
    const viewport = viewportRef.current;
    const cols = columnsRef.current;
    const count = Math.max(1, totalPagesRef.current);
    const idx = Math.min(pageIndexRef.current, count - 1);
    const fraction = count <= 1 ? 0 : idx / (count - 1);
    const globalPercent = computeGlobalPercent(metrics, chapter.chapterIndex, fraction);

    if (prose && viewport) {
      let prevTransition: string | null = null;
      if (cols) {
        prevTransition = cols.style.transition;
        cols.style.transition = 'none';
        void cols.offsetHeight;
      }
      try {
        return capturePaginatedAnchor(
          prose,
          viewport.getBoundingClientRect(),
          chapter,
          globalPercent
        );
      } finally {
        if (cols && prevTransition !== null) {
          cols.style.transition = prevTransition;
        }
      }
    }

    const dummy = document.createElement('div');
    return buildAnchorFromBlock(chapter, dummy, 0, globalPercent);
  }, [chapter, metrics]);

  useLayoutEffect(() => {
    captureAnchorRef.current = captureCurrentAnchor;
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
    const pageH = Math.max(1, layoutRef.current.pageHeight || 520);
    const fraction =
      count <= 1 ? 0 : Math.min(1, (idx + Math.min(1, lineOffsetRef.current / pageH)) / (count - 1));
    const globalPercent = computeGlobalPercent(metrics, chapter.chapterIndex, fraction);
    const anchor = captureCurrentAnchor();
    lastAnchorRef.current = anchor;

    onLocationChange({
      chapterIndex: chapter.chapterIndex,
      chapterTitle: chapter.title,
      chapterFraction: fraction,
      globalPercent,
      pageInChapter: idx + 1,
      totalPagesInChapter: count,
      anchor,
    });
  }, [captureCurrentAnchor, chapter, metrics, onLocationChange]);

  // Emit location update & capture ReadingAnchor on settled page change.
  // lineOffsetPx included: line steps must refresh the cached anchor,
  // otherwise a later resize/fullscreen snapshot resolves from the
  // stale page-top anchor and loses the within-page line position.
  useEffect(() => {
    if (!layout.measured) return;
    emitCurrentLocation();
  }, [layout.measured, pageIndex, lineOffsetPx, totalPages, emitCurrentLocation]);

  const turnPage = useCallback(
    (direction: 'prev' | 'next') => {
      pendingAnchorRef.current = null;
      cancelLayoutSnapshot();
      if (direction === 'next') {
        if (pageIndexRef.current < totalPagesRef.current - 1) {
          setAnimateSlide(animation === 'slide');
          if (animation === 'fade') setFadeKey((k) => k + 1);
          if (animation === 'cover') {
            setCoverTurn((prev) => ({ dir: 'next', seq: (prev?.seq ?? 0) + 1 }));
          }
          setPageIndex((p) => Math.min(totalPagesRef.current - 1, p + 1));
          setLineOffset(0);
        } else if (chapter.chapterIndex < book.chapterCount - 1) {
          onRequestChapter(chapter.chapterIndex + 1, false);
        }
      } else {
        if (pageIndexRef.current > 0) {
          setAnimateSlide(animation === 'slide');
          if (animation === 'fade') setFadeKey((k) => k + 1);
          if (animation === 'cover') {
            setCoverTurn((prev) => ({ dir: 'prev', seq: (prev?.seq ?? 0) + 1 }));
          }
          setPageIndex((p) => Math.max(0, p - 1));
          setLineOffset(0);
        } else if (chapter.chapterIndex > 0) {
          onRequestChapter(chapter.chapterIndex - 1, true);
        }
      }
    },
    [animation, book.chapterCount, cancelLayoutSnapshot, chapter.chapterIndex, onRequestChapter, setLineOffset]
  );

  // One-line stepping within/across pages: the offset carries across page
  // boundaries (next line after the page bottom is the next page's first
  // line), and chapter boundaries cross at the ends.
  const stepLine = useCallback(
    (deltaLines: number) => {
      pendingAnchorRef.current = null;
      cancelLayoutSnapshot();
      setAnimateSlide(false);
      const pageH = Math.max(1, layoutRef.current.pageHeight || 520);
      const lh = measureLineHeightPx() ?? lineHeightRef.current;
      lineHeightRef.current = lh;
      let page = pageIndexRef.current;
      let off = lineOffsetRef.current + deltaLines * lh;
      while (off >= pageH) {
        if (page < totalPagesRef.current - 1) {
          page += 1;
          off -= pageH;
        } else if (chapter.chapterIndex < book.chapterCount - 1) {
          onRequestChapter(chapter.chapterIndex + 1, false);
          return;
        } else {
          off = pageH - lh;
          break;
        }
      }
      while (off < 0) {
        if (page > 0) {
          page -= 1;
          off += pageH;
        } else if (chapter.chapterIndex > 0) {
          onRequestChapter(chapter.chapterIndex - 1, true);
          return;
        } else {
          off = 0;
          break;
        }
      }
      setPageIndex(page);
      pageIndexRef.current = page;
      setLineOffset(off);
    },
    [book.chapterCount, cancelLayoutSnapshot, chapter.chapterIndex, measureLineHeightPx, onRequestChapter, setLineOffset]
  );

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
    if (e.touches.length === 1 && touchStateRef.current.pinchDist === null && touchStateRef.current.dragY !== null) {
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
  const fadeClass = animation === 'fade' && fadeKey > 0 ? 'paginated-fade-enter' : '';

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
          key={fadeClass ? fadeKey : 'static'}
          ref={viewportRef}
          class={`paginated-viewport ${fadeClass}`}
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
                emitCurrentLocation();
              }
            }}
            style={{
              width: `${layout.pageWidth}px`,
              height: `${layout.pageHeight}px`,
              columnWidth: `${layout.pageWidth}px`,
              columnGap: `${COLUMN_GAP}px`,
              transform: `translate3d(-${pageIndex * stride}px, ${-lineOffsetPx}px, 0)`,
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
            <span ref={sentinelRef} class="paginated-end-sentinel" aria-hidden="true">
              &#8203;
            </span>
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
