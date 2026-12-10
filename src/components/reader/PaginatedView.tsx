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
import { clampToScreenSize, normalizePagedOffset } from '@/reader/scrollChrome';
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
  const [lineOffset, setLineOffset] = useState(0);
  const [lineHeightPx, setLineHeightPx] = useState(() => Math.max(1, Math.round(fontSize * 1.55)));
  const [pageIndex, setPageIndex] = useState(0);
  const [totalPages, setTotalPages] = useState(1);
  const [animateSlide, setAnimateSlide] = useState(false);
  const [fadeKey, setFadeKey] = useState(0);
  const [coverTurn, setCoverTurn] = useState<{ dir: 'prev' | 'next'; seq: number } | null>(null);
  const [previewFootnotes, setPreviewFootnotes] = useState<PreviewFootnoteItem[]>([]);

  const pageIndexRef = useRef(0);
  const fontSizeRef = useRef(fontSize);
  const lineOffsetRef = useRef(0);
  const lineHeightRef = useRef(Math.max(1, Math.round(fontSize * 1.55)));
  const layoutRef = useRef(layout);
  const wheelLineAccumRef = useRef(0);
  const lineDragRef = useRef<{ startY: number; startContentLines: number } | null>(null);
  const totalPagesRef = useRef(1);
  const appliedRevisionRef = useRef(-1);
  const pendingAnchorRef = useRef<PaginatedTarget | null>(null);
  const lastAnchorRef = useRef<ReadingAnchor | null>(null);
  const layoutSnapshotRef = useRef<{
    anchor: ReadingAnchor | null;
    contentLines: number;
    prevWidth: number;
    prevLineHeight: number;
    chapterIndex: number;
  } | null>(null);
  const layoutSettleTimerRef = useRef<number | null>(null);
  const captureAnchorRef = useRef<(() => ReadingAnchor) | null>(null);
  const chapterIndexRef = useRef(chapter.chapterIndex);
  const lastWheelTurnAtRef = useRef(0);
  const latchedPreviewKeyRef = useRef('');
  const touchStateRef = useRef<{
    startX: number;
    startY: number;
    startTime: number;
    pinchDist: number | null;
    pinchFont: number;
  }>({
    startX: 0,
    startY: 0,
    startTime: 0,
    pinchDist: null,
    pinchFont: fontSize,
  });
  const justSwipedRef = useRef(false);
  const longPress = useTouchLongPressSelection(stageRef);

  pageIndexRef.current = pageIndex;
  chapterIndexRef.current = chapter.chapterIndex;
  fontSizeRef.current = fontSize;
  totalPagesRef.current = totalPages;

  // Returns the measured line height, or null when it cannot be read right
  // now (prose not mounted yet, or a transient non-px computed value during
  // fullscreen/resize animations). Callers must keep the previously locked
  // value in that case: treating the font-size fallback as a real measure
  // would falsely look like a line-height change mid-transition and divert
  // layout preservation into the anchor path with wrong line counts.
  const measureLineHeightPx = useCallback((): number | null => {
    const prose = proseRef.current;
    if (!prose) return null;
    const px = Number.parseFloat(getComputedStyle(prose).lineHeight);
    return Number.isFinite(px) && px > 0 ? Math.max(1, Math.round(px)) : null;
  }, []);

  const cancelLayoutSnapshot = useCallback(() => {
    layoutSnapshotRef.current = null;
    if (layoutSettleTimerRef.current !== null) {
      window.clearTimeout(layoutSettleTimerRef.current);
      layoutSettleTimerRef.current = null;
    }
  }, []);

  // Applies the pre-transition snapshot once the stage size has settled.
  // Size transitions (fullscreen, chrome show/hide) can arrive as a burst of
  // intermediate sizes (notably in Firefox); preserving per intermediate
  // measure compounds rounding errors, so we resolve exactly once at the end.
  const applyLayoutSnapshot = useCallback(() => {
    const snap = layoutSnapshotRef.current;
    layoutSnapshotRef.current = null;
    if (!snap) return;
    if (snap.chapterIndex !== chapterIndexRef.current) return;
    const lh = Math.max(1, lineHeightRef.current);
    const finalW = layoutRef.current.pageWidth;
    const finalH = layoutRef.current.pageHeight;
    const finalLines = Math.max(1, Math.floor(finalH / lh));
    const lastPage = Math.max(0, totalPagesRef.current - 1);

    const applyLineMath = () => {
      let newIndex = Math.max(0, Math.floor(snap.contentLines / finalLines));
      let newOffset = snap.contentLines - newIndex * finalLines;
      if (newIndex > lastPage) {
        // Trailing-empty-space positions can exceed the final page count
        // after the page height shrinks; land on the last page instead.
        newIndex = lastPage;
        newOffset = Math.min(Math.max(0, newOffset), finalLines - 1);
      }
      pageIndexRef.current = newIndex;
      setPageIndex(newIndex);
      lineOffsetRef.current = newOffset;
      setLineOffset(newOffset);
    };

    // A few px of width jitter during browser fullscreen transitions does not
    // materially rewrap lines; treat it as the same width (line math), and
    // only fall back to anchor resolution for genuine reflows (width or
    // line-height changes, where line coordinates are no longer comparable).
    const sameWidth = Math.abs(finalW - snap.prevWidth) <= 4;
    const sameLineHeight = lh === snap.prevLineHeight;
    if (sameWidth && sameLineHeight) {
      applyLineMath();
      return;
    }
    const anchor = snap.anchor ?? lastAnchorRef.current;
    if (!anchor) {
      applyLineMath();
      return;
    }
    const pos = resolveAnchorPosition({
      kind: 'anchor',
      anchor,
      chapterIndex: snap.chapterIndex,
      revision: -1,
    });
    if (!pos) {
      applyLineMath();
      return;
    }
    const newIndex = Math.min(lastPage, pos.pageIndex);
    const off = Math.max(0, Math.min(finalLines - 1, pos.offset));
    pageIndexRef.current = newIndex;
    setPageIndex(newIndex);
    lineOffsetRef.current = off;
    setLineOffset(off);
  }, []);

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
    const nextLineHeight = measureLineHeightPx() ?? lineHeightRef.current;
    const prev = layoutRef.current;
    if (prev.measured) {
      const prevLines = Math.max(1, Math.floor(prev.pageHeight / Math.max(1, lineHeightRef.current)));
      const nextLines = Math.max(1, Math.floor(nextH / Math.max(1, nextLineHeight)));
      if (nextW !== prev.pageWidth || nextLines !== prevLines) {
        // Capture the pre-transition position once, then resolve it a single
        // time after the size settles (see applyLayoutSnapshot).
        if (!layoutSnapshotRef.current) {
          // Capture the anchor NOW, synchronously: the columns still carry
          // the old layout inline styles (React has not committed the new
          // size yet), so DOM probing sees the pre-transition position. The
          // cached lastAnchorRef may already describe an intermediate size.
          layoutSnapshotRef.current = {
            anchor: captureAnchorRef.current?.() ?? lastAnchorRef.current,
            contentLines: pageIndexRef.current * prevLines + lineOffsetRef.current,
            prevWidth: prev.pageWidth,
            prevLineHeight: Math.max(1, lineHeightRef.current),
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
      }
    }
    lineHeightRef.current = nextLineHeight;
    setLineHeightPx((p) => (p === nextLineHeight ? p : nextLineHeight));
    layoutRef.current = { pageWidth: nextW, pageHeight: nextH, measured: true };
    setLayout((prevLayout) =>
      prevLayout.measured && prevLayout.pageWidth === nextW && prevLayout.pageHeight === nextH
        ? prevLayout
        : { pageWidth: nextW, pageHeight: nextH, measured: true }
    );
  }, [measureLineHeightPx, applyLayoutSnapshot]);

  useLayoutEffect(() => {
    measureStage();
    const stage = stageRef.current;
    if (!stage) return;
    // ResizeObserver is the primary size signal, but Firefox fullscreen
    // transitions can step through intermediate sizes (and lagging screen /
    // visualViewport reports that skew clampToScreenSize) without a final
    // RO delivery once the size settles. Re-measure on window/visualViewport
    // resizes and after fullscreenchange settles so a transiently
    // mis-measured layout is corrected instead of sticking.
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
    // NOTE: the settle timer must NOT be cleared here — this effect re-runs
    // on every layoutSignature change (e.g. isFullscreen flips, which is
    // exactly what starts the transition), and clearing would strand the
    // pending snapshot forever. It is cleared only on unmount below.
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

  // Resolves a navigation target to a full (pageIndex, lineOffset) pair in
  // the currently measured layout. Every path that repositions by page must
  // also derive the offset: changing the page alone silently shifts the
  // absolute line by whole pages (the offset-loss bug behind fullscreen
  // position jumps). Offset counts whole line boxes above the anchor within
  // its column; dividing pixels by the line height instead would drift
  // whenever paragraph margins/headings accumulate inside the column.
  const resolveAnchorPosition = useCallback(
    (target: PaginatedTarget): { pageIndex: number; offset: number } | null => {
      const prose = proseRef.current;
      const cols = columnsRef.current;
      if (!prose || !cols) return null;
      const lh = Math.max(1, lineHeightRef.current);
      const finalW = layoutRef.current.pageWidth;
      const finalH = layoutRef.current.pageHeight;
      const finalLines = Math.max(1, Math.floor(finalH / lh));
      const resolution =
        target.kind === 'anchor' && target.anchor
          ? resolveAnchorInContainer(prose, target.anchor)
          : null;
      const rect = resolution ? measureAnchorRect(resolution) : measureReaderTarget(prose, target);
      if (!rect) return null;
      const colsRect = cols.getBoundingClientRect();
      const stride = Math.max(1, finalW + COLUMN_GAP);
      const pageIndex = Math.max(0, Math.floor((rect.left - colsRect.left + 2) / stride));
      let off: number | null = null;
      const range = resolution?.range ?? null;
      if (range) {
        const doc = prose.ownerDocument;
        const span = doc.createRange();
        span.selectNodeContents(prose);
        span.setEnd(range.startContainer, range.startOffset);
        const colLeft = colsRect.left + pageIndex * stride;
        const tops = new Set<number>();
        let sawColumnFragment = false;
        for (const frag of Array.from(span.getClientRects())) {
          if (frag.height === 0) continue;
          if (frag.left < colLeft - 2 || frag.left >= colLeft + finalW) continue;
          sawColumnFragment = true;
          if (frag.top < rect.top - 2) tops.add(Math.round(frag.top));
        }
        if (sawColumnFragment) off = tops.size;
      }
      if (off === null) {
        // rect.top - colsRect.top is the target's within-column top minus the
        // current line-offset shift; adding the shift back yields its pure
        // within-column offset (all columns share one top).
        const withinTop = rect.top - colsRect.top + lineOffsetRef.current * lh;
        off = Math.round(withinTop / lh);
      }
      return { pageIndex, offset: Math.max(0, Math.min(finalLines - 1, off)) };
    },
    []
  );

  // Measure pages & apply target position when chapter, layout, font size, or navigation target changes.
  useLayoutEffect(() => {
    const count = computePageCount();
    setTotalPages(count);
    totalPagesRef.current = count;

    if (!layout.measured) {
      return;
    }

    let nextPage = pageIndexRef.current;
    let nextOffset = lineOffsetRef.current;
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
        nextPage = resolved !== null ? Math.min(count - 1, resolved.pageIndex) : 0;
        nextOffset = resolved !== null ? resolved.offset : 0;
      } else {
        pendingAnchorRef.current = null;
        nextPage = 0;
        nextOffset = 0;
      }
    } else if (
      pendingAnchorRef.current &&
      !layoutSnapshotRef.current &&
      pendingAnchorRef.current.revision === initialTarget.revision &&
      initialTarget.chapterIndex === chapter.chapterIndex
    ) {
      // Re-resolve anchor if stage height/width settled (e.g., ResizeObserver or footnote preview bar)
      // before any manual page turn occurred.
      const resolved = resolveAnchorPosition(pendingAnchorRef.current);
      if (resolved !== null) {
        nextPage = Math.min(count - 1, resolved.pageIndex);
        nextOffset = resolved.offset;
      }
    }

    // Clamp into the valid page range, folding the excess lines into the
    // offset so the absolute line position survives a page-count shrink
    // instead of silently jumping by whole pages.
    if (nextPage > count - 1) {
      const per = Math.max(1, Math.floor(layout.pageHeight / Math.max(1, lineHeightRef.current)));
      nextOffset = Math.min(per - 1, nextOffset + (nextPage - (count - 1)) * per);
      nextPage = Math.max(0, count - 1);
    }
    if (nextPage < 0) {
      nextPage = 0;
    }

    setPageIndex(nextPage);
    pageIndexRef.current = nextPage;
    if (nextOffset !== lineOffsetRef.current) {
      lineOffsetRef.current = nextOffset;
      setLineOffset(nextOffset);
    }
  }, [chapter, layout.measured, layout.pageWidth, layout.pageHeight, fontSize, layoutSignature, initialTarget, computePageCount, resolveAnchorPosition]);

  // Hydrate inline images and re-measure totalPages once images finish loading.
  useEffect(() => {
    const prose = proseRef.current;
    if (!prose) return;
    return hydrateChapterImages(prose, book.pathHash, () => {
      const count = computePageCount();
      setTotalPages(count);
      totalPagesRef.current = count;
      if (pageIndexRef.current >= count) {
        const clamped = Math.max(0, count - 1);
        const per = Math.max(
          1,
          Math.floor((layoutRef.current.pageHeight || 520) / Math.max(1, lineHeightRef.current))
        );
        const folded = Math.min(per - 1, lineOffsetRef.current + (pageIndexRef.current - clamped) * per);
        pageIndexRef.current = clamped;
        setPageIndex(clamped);
        if (folded !== lineOffsetRef.current) {
          lineOffsetRef.current = folded;
          setLineOffset(folded);
        }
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

  const pageFraction = useCallback((idx: number, count: number): number => {
    if (count <= 1) return 0;
    const per = Math.max(1, Math.floor((layoutRef.current.pageHeight || 520) / Math.max(1, lineHeightRef.current)));
    return Math.min(1, Math.max(0, (idx + lineOffsetRef.current / per) / (count - 1)));
  }, []);

  const captureCurrentAnchor = useCallback((): ReadingAnchor => {
    const prose = proseRef.current;
    const viewport = viewportRef.current;
    const cols = columnsRef.current;
    const count = Math.max(1, totalPagesRef.current);
    const idx = Math.min(pageIndexRef.current, count - 1);
    const fraction = pageFraction(idx, count);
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

  captureAnchorRef.current = captureCurrentAnchor;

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
    const count = Math.max(1, totalPagesRef.current);
    const idx = Math.min(pageIndexRef.current, count - 1);
    const fraction = pageFraction(idx, count);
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
  useEffect(() => {
    if (!layout.measured) return;
    emitCurrentLocation();
  }, [layout.measured, pageIndex, totalPages, lineOffset, emitCurrentLocation]);

  // A new chapter always starts at its first page top (offset reset).
  useEffect(() => {
    cancelLayoutSnapshot();
    lineOffsetRef.current = 0;
    setLineOffset(0);
  }, [chapter.chapterIndex, cancelLayoutSnapshot]);

  const linesPerPageNow = useCallback((): number => {
    return Math.max(1, Math.floor((layoutRef.current.pageHeight || 520) / Math.max(1, lineHeightRef.current)));
  }, []);

  /**
   * Applies an absolute line position (lines from chapter start). Returns
   * whether a chapter boundary was crossed (offset resets in the new chapter).
   */
  const applyPagedLines = useCallback(
    (contentLines: number): { crossed: boolean; pageIndex: number } => {
      // Explicit user movement supersedes any in-flight layout preservation
      // and the initial navigation target's pending anchor.
      cancelLayoutSnapshot();
      pendingAnchorRef.current = null;
      const norm = normalizePagedOffset(0, contentLines, linesPerPageNow(), totalPagesRef.current);
      if (norm.boundary === 'next-chapter') {
        if (chapter.chapterIndex < book.chapterCount - 1) {
          onRequestChapter(chapter.chapterIndex + 1, false);
        }
        return { crossed: true, pageIndex: pageIndexRef.current };
      }
      if (norm.boundary === 'prev-chapter') {
        if (chapter.chapterIndex > 0) {
          onRequestChapter(chapter.chapterIndex - 1, true);
        }
        return { crossed: true, pageIndex: pageIndexRef.current };
      }
      pageIndexRef.current = norm.pageIndex;
      setPageIndex(norm.pageIndex);
      lineOffsetRef.current = norm.lineOffset;
      setLineOffset(norm.lineOffset);
      return { crossed: false, pageIndex: norm.pageIndex };
    },
    [book.chapterCount, chapter.chapterIndex, linesPerPageNow, onRequestChapter, cancelLayoutSnapshot]
  );

  const stepLine = useCallback(
    (deltaLines: number) => {
      setAnimateSlide(false);
      const locked = measureLineHeightPx() ?? lineHeightRef.current;
      lineHeightRef.current = locked;
      const per = Math.max(1, Math.floor((layoutRef.current.pageHeight || 520) / Math.max(1, locked)));
      applyPagedLines(pageIndexRef.current * per + lineOffsetRef.current + deltaLines);
    },
    [applyPagedLines, measureLineHeightPx]
  );

  const turnPage = useCallback(
    (direction: 'prev' | 'next') => {
      pendingAnchorRef.current = null;
      const per = Math.max(1, Math.floor((layoutRef.current.pageHeight || 520) / Math.max(1, lineHeightRef.current)));
      const total = pageIndexRef.current * per + lineOffsetRef.current;
      if (direction === 'prev' && total === 0) {
        if (chapter.chapterIndex > 0) {
          onRequestChapter(chapter.chapterIndex - 1, true);
        }
        return;
      }
      // One screenful from the current position, preserving the line offset;
      // retreating into the chapter start lands exactly at its first page top.
      const target = direction === 'next' ? total + per : Math.max(0, total - per);
      const prevPage = pageIndexRef.current;
      const { crossed, pageIndex: newPage } = applyPagedLines(target);
      if (crossed) return;
      if (newPage !== prevPage) {
        setAnimateSlide(animation === 'slide');
        if (animation === 'fade') setFadeKey((k) => k + 1);
        if (animation === 'cover') {
          setCoverTurn((prev) => ({ dir: direction, seq: (prev?.seq ?? 0) + 1 }));
        }
      } else {
        setAnimateSlide(false);
      }
    },
    [animation, applyPagedLines, book.chapterCount, chapter.chapterIndex, onRequestChapter]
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
  }, [turnRequest, stepLine, turnPage]);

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

    if (!Number.isFinite(delta) || delta === 0) {
      return;
    }

    e.preventDefault();
    if (e.altKey) {
      // Alt+wheel is the reserve line-scroll gesture; plain wheel stays
      // page paging (main mode). Accumulate pixels into whole lines.
      wheelLineAccumRef.current += delta;
      const lh = Math.max(1, lineHeightRef.current);
      let guard = 0;
      while (wheelLineAccumRef.current >= lh && guard++ < 20) {
        stepLine(1);
        wheelLineAccumRef.current -= lh;
      }
      while (wheelLineAccumRef.current <= -lh && guard++ < 20) {
        stepLine(-1);
        wheelLineAccumRef.current += lh;
      }
      if (guard >= 20) wheelLineAccumRef.current = 0;
      return;
    }

    if (Math.abs(delta) < 18) {
      return;
    }
    const now = Date.now();
    if (now - lastWheelTurnAtRef.current < 280) {
      return;
    }
    lastWheelTurnAtRef.current = now;
    turnPage(delta > 0 ? 'next' : 'prev');
  };

  const handleTouchStart = (e: TouchEvent) => {
    lineDragRef.current = null;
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
    }
  };

  const handleTouchMove = (e: TouchEvent) => {
    longPress.handleTouchMove(e);
    // Vertical drag = line scrolling. Movement past the long-press threshold
    // already cancels text selection activation in the long-press hook, and
    // an active selection disables dragging entirely so selection wins.
    if (
      e.touches.length === 1 &&
      touchStateRef.current.pinchDist === null &&
      !longPress.selectionActive
    ) {
      const t0 = e.touches[0]!;
      const targetEl = e.target as HTMLElement | null;
      const interactive = targetEl?.closest(
        'a[href], a[data-footnote], button, input, select, textarea, label, [role="button"], [role="link"]'
      );
      const sel = window.getSelection();
      const hasSelection = Boolean(sel && !sel.isCollapsed && sel.toString().trim().length > 0);
      if (!interactive && !hasSelection) {
        const dx = t0.clientX - touchStateRef.current.startX;
        const dy = t0.clientY - touchStateRef.current.startY;
        if (
          !lineDragRef.current &&
          Math.abs(dy) > 10 &&
          Math.abs(dy) > Math.abs(dx) * 1.35
        ) {
          const per = Math.max(
            1,
            Math.floor((layoutRef.current.pageHeight || 520) / Math.max(1, lineHeightRef.current))
          );
          lineDragRef.current = {
            startY: t0.clientY,
            startContentLines: pageIndexRef.current * per + lineOffsetRef.current,
          };
        }
        if (lineDragRef.current) {
          e.preventDefault();
          setAnimateSlide(false);
          const lh = Math.max(1, lineHeightRef.current);
          const targetLines =
            lineDragRef.current.startContentLines +
            Math.round((lineDragRef.current.startY - t0.clientY) / lh);
          const { crossed } = applyPagedLines(targetLines);
          if (crossed) lineDragRef.current = null;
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
    if (lineDragRef.current) {
      lineDragRef.current = null;
      justSwipedRef.current = true;
      window.setTimeout(() => {
        justSwipedRef.current = false;
      }, 300);
      return;
    }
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
        onTouchCancel={() => {
          lineDragRef.current = null;
          longPress.handleTouchEnd();
        }}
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
              transform: `translate3d(-${pageIndex * stride}px, ${-lineOffset * lineHeightPx}px, 0)`,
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
