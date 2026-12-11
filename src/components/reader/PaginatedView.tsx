import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { useI18n } from '@/i18n';
import { isTauri } from '@/platform/env';
import {
  buildAnchorFromBlock,
  captureVerticalAnchor,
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

// Forward page step by line BOTTOMS (matching the snapped visible
// height): the next page starts at the first line whose bottom is past
// the current screenful. Stepping by line TOPS instead duplicated the
// last line of a page whenever the following line's top fell just past
// pageH while its predecessor's bottom still fit — the duplicated line
// showed at the bottom of one page and the top of the next.
export function computeForwardPageStart(
  tops: number[],
  bottoms: number[],
  from: number,
  pageH: number
): number {
  if (tops.length === 0) return from + pageH;
  const limit = from + pageH + 0.5;
  let lo = 0;
  let hi = bottoms.length - 1;
  let idx = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (bottoms[mid]! <= limit) {
      idx = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  if (idx < 0) return tops[0]!;
  const nextIdx = idx + 1;
  return nextIdx < tops.length ? tops[nextIdx]! : tops[tops.length - 1]!;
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

  const [layout, setLayout] = useState({ pageWidth: 640, pageHeight: 520, measured: false, topClipPx: 0 });
  // Position model: a single pixel scroll offset into the chapter flow,
  // snapped to line tops. Pages are derived (screenfuls from the chapter
  // start) purely for display/progress — they never drive rendering, so a
  // resize/fullscreen transition re-anchors the first visible line exactly
  // and the viewport always shows a full screenful of text.
  const [scrollPx, setScrollPxState] = useState(0);
  // Bumped when async layout settles (webfonts, inline images) shift line
  // positions: invalidates the line-range cache and re-snaps the scroll
  // offset to the anchor line's top in the new layout.
  const [layoutGen, setLayoutGen] = useState(0);
  const [totalPages, setTotalPages] = useState(1);
  const [animateSlide, setAnimateSlide] = useState(false);
  const [fadeKey, setFadeKey] = useState(0);
  const [coverTurn, setCoverTurn] = useState<{ dir: 'prev' | 'next'; seq: number } | null>(null);
  const [previewFootnotes, setPreviewFootnotes] = useState<PreviewFootnoteItem[]>([]);

  const scrollPxRef = useRef(0);
  const fontSizeRef = useRef(fontSize);
  const lineHeightRef = useRef(Math.max(1, fontSize * 1.55));
  const layoutRef = useRef(layout);
  const wheelLineAccumRef = useRef(0);
  const lineDragRef = useRef<{ startY: number; startScrollPx: number } | null>(null);
  const totalPagesRef = useRef(1);
  const appliedRevisionRef = useRef(-1);
  const pendingAnchorRef = useRef<PaginatedTarget | null>(null);
  const lastAnchorRef = useRef<ReadingAnchor | null>(null);
  const lineTopsRef = useRef<{ key: string; tops: number[]; bottoms: number[]; builtAt: number } | null>(null);
  const imagesGenRef = useRef(0);
  const layoutSnapshotRef = useRef<{
    anchor: ReadingAnchor | null;
    scrollPx: number;
    contentHeight: number;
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

  scrollPxRef.current = scrollPx;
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
    // Keep the exact fractional line height: rounding to whole pixels makes
    // the rendered offset drift by up to half a pixel per line, which moves
    // the first visible line once the offset grows large.
    return Number.isFinite(px) && px > 0 ? Math.max(1, px) : null;
  }, []);

  const cancelLayoutSnapshot = useCallback(() => {
    layoutSnapshotRef.current = null;
    if (layoutSettleTimerRef.current !== null) {
      window.clearTimeout(layoutSettleTimerRef.current);
      layoutSettleTimerRef.current = null;
    }
  }, []);

  const getContentHeight = useCallback((): number => {
    const prose = proseRef.current;
    if (!prose) return 0;
    const fromOffset = prose.offsetHeight || 0;
    const fromScroll = prose.scrollHeight || 0;
    const fromRect = prose.getBoundingClientRect().height || 0;
    return Math.max(fromOffset, fromScroll, fromRect);
  }, []);

  const getLineRanges = useCallback((): { tops: number[]; bottoms: number[] } => {
    const prose = proseRef.current;
    if (!prose) return { tops: [], bottoms: [] };
    const key = `${chapterIndexRef.current}:${layoutRef.current.pageWidth}:${layoutRef.current.pageHeight}:${fontSizeRef.current}:${imagesGenRef.current}`;
    const cached = lineTopsRef.current;
    // Short TTL on top of the key: layout can shift without any key
    // component changing (footnote preview bar appearing, late image
    // hydration in a neighbor block, font fallback swap finishing).
    // User-paced turns are >250ms apart, so turn-time measurements are
    // always fresh; burst calls (resize storms, emits) reuse the cache.
    if (cached && cached.key === key && Date.now() - cached.builtAt < 250) return cached;
    const lh = Math.max(1, lineHeightRef.current);
    const proseRect = prose.getBoundingClientRect();
    const span = document.createRange();
    span.selectNodeContents(prose);
    const raw = Array.from(span.getClientRects())
      .filter((f) => f.height > 0)
      .map((f) => ({ top: f.top - proseRect.top, bottom: f.bottom - proseRect.top }))
      .sort((a, b) => a.top - b.top);
    // One visual line can yield several fragments whose tops differ by a
    // subpixel (mixed inline styles) — cluster within half a line height,
    // tracking each cluster's max bottom for viewport-edge snapping.
    const tops: number[] = [];
    const bottoms: number[] = [];
    for (const frag of raw) {
      if (tops.length === 0 || frag.top - tops[tops.length - 1]! > lh * 0.5) {
        tops.push(frag.top);
        bottoms.push(frag.bottom);
      } else if (frag.bottom > bottoms[bottoms.length - 1]!) {
        bottoms[bottoms.length - 1] = frag.bottom;
      }
    }
    const ranges = { key, tops, bottoms, builtAt: Date.now() };
    lineTopsRef.current = ranges;
    return ranges;
  }, []);

  const getLineTops = useCallback((): number[] => getLineRanges().tops, [getLineRanges]);

  // Largest line top at or before px (0 when the chapter has no measured
  // lines, e.g. jsdom — positions then stay purely pixel-based).
  const snapDownPx = useCallback(
    (px: number): number => {
      if (px <= 0) return 0;
      const tops = getLineTops();
      if (tops.length === 0) return px;
      let lo = 0;
      let hi = tops.length - 1;
      let ans = tops[0]!;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (tops[mid]! <= px) {
          ans = tops[mid]!;
          lo = mid + 1;
        } else {
          hi = mid - 1;
        }
      }
      return Math.max(0, ans);
    },
    [getLineTops]
  );

  const setScrollPx = useCallback((px: number) => {
    scrollPxRef.current = px;
    setScrollPxState(px);
  }, []);

  const forwardPageStartPx = useCallback(
    (from: number, pageH: number): number => {
      const { tops, bottoms } = getLineRanges();
      return computeForwardPageStart(tops, bottoms, from, pageH);
    },
    [getLineRanges]
  );

  // Canonical segmentation of the chapter from its start: page starts are
  // s0=0, s(k+1)=forwardPageStart(s(k)) — exactly the sequence forward paging
  // walks. The last canonical start is where an 'end' arrival (prev-turn
  // from the next chapter) must land so back-and-forth boundary crossings
  // are identity operations at unchanged screen size, with no remembered
  // positions. (Entries mid-chapter via TOC/bookmark can drift from this
  // sequence by accumulated snap remainders, bounded by a few lines.)
  const canonicalLastPageStartPx = useCallback(
    (pageH: number): number => {
      const contentH = getContentHeight();
      if (contentH <= pageH) return 0;
      const { bottoms } = getLineRanges();
      const lastBottom = bottoms.length > 0 ? bottoms[bottoms.length - 1]! : contentH;
      const maxPages = Math.ceil(contentH / pageH) + 2;
      let start = 0;
      for (let i = 0; i < maxPages; i++) {
        if (start + pageH >= lastBottom - 0.5) return start;
        const next = forwardPageStartPx(start, pageH);
        if (next <= start) return start;
        start = next;
      }
      return start;
    },
    [getContentHeight, getLineRanges, forwardPageStartPx]
  );

  // Index of the largest line top at or before px (-1 when none).
  const lineIndexAtOrBefore = useCallback(
    (px: number): number => {
      const tops = getLineTops();
      let lo = 0;
      let hi = tops.length - 1;
      let ans = -1;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (tops[mid]! <= px) {
          ans = mid;
          lo = mid + 1;
        } else {
          hi = mid - 1;
        }
      }
      return ans;
    },
    [getLineTops]
  );

  // Inverse of the forward page step: the page start whose forward step
  // lands exactly on cur. Plain snapDown(cur - pageH) undershoots by up to
  // a line (the forward snap already discarded the remainder), so repeated
  // back/forward cycles would creep earlier every time. Advance line by
  // line until the forward step from the candidate reaches cur.
  const pageStartBeforePx = useCallback(
    (cur: number, pageH: number): number => {
      const tops = getLineTops();
      if (tops.length === 0) return Math.max(0, cur - pageH);
      let idx = Math.max(0, lineIndexAtOrBefore(Math.max(0, cur - pageH)));
      for (let guard = 0; guard < 64; guard++) {
        const start = tops[idx]!;
        if (forwardPageStartPx(start, pageH) >= cur - 0.5) return start;
        if (idx >= tops.length - 1) return start;
        idx++;
      }
      return tops[idx]!;
    },
    [getLineTops, lineIndexAtOrBefore, forwardPageStartPx]
  );

  // Viewport height snapped down to a line bottom so no partial line peeks
  // at the bottom edge (the flow has no column breaks to align to). Falls
  // back to the full page height when line geometry is unavailable.
  const [visibleHeightPx, setVisibleHeightPx] = useState(520);
  useLayoutEffect(() => {
    if (!layout.measured) return;
    const pageH = Math.max(1, layout.pageHeight || 520);
    const { bottoms } = getLineRanges();
    if (bottoms.length === 0) {
      setVisibleHeightPx((prev) => (prev === pageH ? prev : pageH));
      return;
    }
    const limit = scrollPxRef.current + pageH + 0.5;
    let lo = 0;
    let hi = bottoms.length - 1;
    let idx = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (bottoms[mid]! <= limit) {
        idx = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    const snapped =
      idx < 0 ? pageH : Math.max(1, Math.min(pageH, bottoms[idx]! - scrollPxRef.current));
    setVisibleHeightPx((prev) => (Math.abs(prev - snapped) < 0.5 ? prev : snapped));
  }, [scrollPx, layout.measured, layout.pageWidth, layout.pageHeight, layoutGen, chapter.chapterIndex, fontSize, totalPages, getLineRanges]);

  // Applies the pre-transition snapshot once the stage size has settled.
  // Size transitions (fullscreen, chrome show/hide) can arrive as a burst of
  // intermediate sizes (notably in Firefox); resolving per intermediate
  // measure compounds errors, so we resolve exactly once at the end: the
  // snapshot anchor (first visible character, captured synchronously before
  // the transition) is resolved in the final flow layout and its line top
  // becomes the scroll offset — the viewport then shows a full screenful
  // starting exactly at the pre-transition line.
  const applyLayoutSnapshot = useCallback(() => {
    const snap = layoutSnapshotRef.current;
    layoutSnapshotRef.current = null;
    if (!snap) return;
    if (snap.chapterIndex !== chapterIndexRef.current) return;
    const contentH = getContentHeight();
    const anchor = snap.anchor ?? lastAnchorRef.current;
    const anchorUsable =
      anchor !== null && !(anchor.blockIndex === 0 && anchor.charOffset === 0 && snap.scrollPx > 0);
    if (anchorUsable) {
      const prose = proseRef.current;
      if (prose) {
        const resolution = resolveAnchorInContainer(prose, anchor!);
        const rect = measureAnchorRect(resolution);
        if (rect) {
          const px = Math.max(0, Math.min(contentH, rect.top - prose.getBoundingClientRect().top));
          setScrollPx(px);
          return;
        }
      }
    }
    // Fallback: scale the pixel offset by the content-height ratio.
    const ratio = snap.contentHeight > 0 ? contentH / snap.contentHeight : 1;
    setScrollPx(snapDownPx(Math.max(0, Math.min(contentH, snap.scrollPx * ratio))));
  }, [getContentHeight, setScrollPx, snapDownPx]);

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
      const dimsChanged = nextW !== prev.pageWidth || nextH !== prev.pageHeight;
      const lineHeightChanged = nextLineHeight !== lineHeightRef.current;
      if (dimsChanged || lineHeightChanged) {
        // Capture the pre-transition position once, then resolve it a single
        // time after the size settles (see applyLayoutSnapshot).
        if (!layoutSnapshotRef.current) {
          // Prefer the anchor from the last settled emit (lastAnchorRef):
          // a fresh capture here runs AFTER the resize layout committed
          // (ResizeObserver is post-layout), so the viewport top has
          // already moved and the capture lands on the previous line —
          // every fullscreen toggle then walks the anchor up a paragraph.
          // The cached anchor's identity (block/char/context) is
          // layout-independent and resolves correctly in the new layout.
          layoutSnapshotRef.current = {
            anchor: lastAnchorRef.current ?? captureAnchorRef.current?.() ?? null,
            scrollPx: scrollPxRef.current,
            contentHeight: getContentHeight(),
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
    // First-line offset inside the viewport (collapsed first-child
    // margin): content above the first line's top — the previous line's
    // bottom sliver — shows in this zone. The viewport clips it away
    // with clip-path instead of any scroll-math changes.
    let nextTopClipPx = prev.topClipPx;
    const proseEl = proseRef.current;
    const vpEl = viewportRef.current;
    if (proseEl && vpEl) {
      const rawPad =
        proseEl.getBoundingClientRect().top + scrollPxRef.current - vpEl.getBoundingClientRect().top;
      if (Number.isFinite(rawPad)) {
        nextTopClipPx = Math.min(48, Math.max(0, Math.round(rawPad * 10) / 10));
      }
    }
    layoutRef.current = { pageWidth: nextW, pageHeight: nextH, measured: true, topClipPx: nextTopClipPx };
    setLayout((prevLayout) =>
      prevLayout.measured &&
      prevLayout.pageWidth === nextW &&
      prevLayout.pageHeight === nextH &&
      prevLayout.topClipPx === nextTopClipPx
        ? prevLayout
        : { pageWidth: nextW, pageHeight: nextH, measured: true, topClipPx: nextTopClipPx }
    );
  }, [measureLineHeightPx, applyLayoutSnapshot, getContentHeight]);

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
    const pageH = Math.max(1, layoutRef.current.pageHeight || 520);
    return Math.max(1, Math.ceil(getContentHeight() / pageH));
  }, [getContentHeight]);

  // Resolves a navigation target to a flow scroll offset (px from chapter
  // start) in the currently measured layout. Both rects carry the same
  // current transform, so their difference is transform-independent.
  const resolveAnchorScrollPx = useCallback(
    (target: PaginatedTarget): number | null => {
      const prose = proseRef.current;
      if (!prose) return null;
      const rect = measureReaderTarget(prose, target);
      if (!rect) return null;
      const px = rect.top - prose.getBoundingClientRect().top;
      return Math.max(0, Math.min(getContentHeight(), px));
    },
    [getContentHeight]
  );

  // Measure pages & apply target position when chapter, layout, font size, or navigation target changes.
  useLayoutEffect(() => {
    const count = computePageCount();
    setTotalPages(count);
    totalPagesRef.current = count;

    if (!layout.measured) {
      return;
    }

    const contentH = getContentHeight();
    const pageH = Math.max(1, layout.pageHeight || layoutRef.current.pageHeight || 520);
    const maxScroll = Math.max(0, contentH - pageH);
    let nextPx = scrollPxRef.current;
    if (
      initialTarget.chapterIndex === chapter.chapterIndex &&
      appliedRevisionRef.current !== initialTarget.revision
    ) {
      appliedRevisionRef.current = initialTarget.revision;
      setAnimateSlide(false);
      if (initialTarget.kind === 'end') {
        pendingAnchorRef.current = null;
        nextPx = canonicalLastPageStartPx(pageH);
      } else if (initialTarget.kind === 'fraction') {
        pendingAnchorRef.current = null;
        const frac = Math.max(0, Math.min(1, initialTarget.fraction ?? 0));
        nextPx = snapDownPx(frac * maxScroll);
      } else if (initialTarget.kind === 'anchor' || initialTarget.kind === 'fragment') {
        pendingAnchorRef.current = initialTarget;
        const resolved = resolveAnchorScrollPx(initialTarget);
        nextPx = resolved !== null ? resolved : 0;
      } else {
        pendingAnchorRef.current = null;
        nextPx = 0;
      }
    } else if (
      pendingAnchorRef.current &&
      !layoutSnapshotRef.current &&
      pendingAnchorRef.current.revision === initialTarget.revision &&
      initialTarget.chapterIndex === chapter.chapterIndex
    ) {
      // Re-resolve anchor if stage height/width settled (e.g., ResizeObserver or footnote preview bar)
      // before any manual page turn occurred.
      const resolved = resolveAnchorScrollPx(pendingAnchorRef.current);
      if (resolved !== null) {
        nextPx = resolved;
      }
    }

    nextPx = Math.max(0, Math.min(contentH, nextPx));
    if (nextPx !== scrollPxRef.current) {
      setScrollPx(nextPx);
    }
  }, [chapter, layout.measured, layout.pageWidth, layout.pageHeight, fontSize, layoutSignature, initialTarget, computePageCount, resolveAnchorScrollPx, getContentHeight, setScrollPx, snapDownPx, canonicalLastPageStartPx]);

  const bumpLayoutGen = useCallback(() => {
    imagesGenRef.current += 1;
    setLayoutGen((g) => g + 1);
  }, []);

  // Hydrate inline images and re-measure totalPages once images finish loading.
  useEffect(() => {
    const prose = proseRef.current;
    if (!prose) return;
    return hydrateChapterImages(prose, book.pathHash, () => {
      bumpLayoutGen();
      const count = computePageCount();
      setTotalPages(count);
      totalPagesRef.current = count;
      const contentH = getContentHeight();
      if (scrollPxRef.current > contentH) {
        setScrollPx(Math.max(0, contentH - Math.max(1, layoutRef.current.pageHeight || 520)));
      }
    });
  }, [book.pathHash, chapter, bumpLayoutGen, computePageCount, getContentHeight, setScrollPx]);

  // Webfonts swap in asynchronously (display: swap): line positions
  // measured with the fallback font go stale, leaving the scroll offset
  // mid-line (cut glyphs at the page edges). Invalidate once fonts settle;
  // the layoutGen effect below re-snaps to the anchor line.
  useEffect(() => {
    let cancelled = false;
    document.fonts?.ready.then(() => {
      if (!cancelled) bumpLayoutGen();
    }).catch(() => {
      // Font loading promise rejected: keep the current measurements.
    });
    return () => {
      cancelled = true;
    };
  }, [bumpLayoutGen]);

  // Detect footnotes visible on the current page for the bottom preview bar (Paginated Mode ONLY).
  useEffect(() => {
    const prose = proseRef.current;
    if (!prose) {
      setPreviewFootnotes([]);
      return;
    }

    const previewKey = `${chapter.chapterIndex}:${Math.floor(scrollPx / Math.max(1, lineHeightRef.current))}:${layout.pageWidth}:${layout.pageHeight}:${fontSize}`;
    const proseRect = prose.getBoundingClientRect();
    const viewTop = scrollPx;
    const viewBottom = scrollPx + Math.max(1, layoutRef.current.pageHeight || layout.pageHeight || 520);
    const links = prose.querySelectorAll<HTMLAnchorElement>('a[data-footnote]');
    const visibleIds: Array<{ id: string; label: string }> = [];
    const seen = new Set<string>();

    links.forEach((link) => {
      const rects = link.getClientRects();
      const firstRect = rects[0] ?? link.getBoundingClientRect();
      if (!firstRect || (firstRect.width === 0 && firstRect.height === 0)) return;
      const flowTop = firstRect.top - proseRect.top;
      if (flowTop >= viewTop - 1 && flowTop < viewBottom) {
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
  }, [book.pathHash, chapter, scrollPx, layout.pageWidth, layout.pageHeight, fontSize]);

  const pageFraction = useCallback((): number => {
    const pageH = Math.max(1, layoutRef.current.pageHeight || 520);
    const maxScroll = Math.max(0, getContentHeight() - pageH);
    if (maxScroll <= 0) return 0;
    return Math.min(1, Math.max(0, scrollPxRef.current / maxScroll));
  }, [getContentHeight]);

  const captureCurrentAnchor = useCallback((): ReadingAnchor => {
    const prose = proseRef.current;
    const viewport = viewportRef.current;
    const cols = columnsRef.current;
    const fraction = pageFraction();
    const globalPercent = computeGlobalPercent(metrics, chapter.chapterIndex, fraction);

    if (prose && viewport) {
      let prevTransition: string | null = null;
      if (cols) {
        prevTransition = cols.style.transition;
        cols.style.transition = 'none';
        void cols.offsetHeight;
      }
      try {
        // Anchor at the first visible line's actual top (prose top +
        // scroll offset), NOT the viewport box top: the stage padding
        // offsets the first line below the viewport top by ~16px, so
        // probing at the box top captures the PREVIOUS line — every
        // fullscreen/resize snapshot then walks the position up a
        // paragraph. Transform-independent, so it is also correct
        // mid-slide-animation.
        const topY = prose.getBoundingClientRect().top + scrollPxRef.current;
        return captureVerticalAnchor(prose, topY, chapter, globalPercent);
      } finally {
        if (cols && prevTransition !== null) {
          cols.style.transition = prevTransition;
        }
      }
    }

    const dummy = document.createElement('div');
    return buildAnchorFromBlock(chapter, dummy, 0, globalPercent);
  }, [chapter, metrics, pageFraction]);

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

  // Re-snap the scroll offset to the first visible line's actual top in
  // the settled layout so the first line is always whole (never cut
  // mid-glyph at the page edges). Layout keeps shifting after
  // turns/resizes (webfont swap, image hydration, footnote preview bar
  // resizing the stage, rewrap), which strands a previously snapped
  // offset mid-line; aligning against live rects (not the cached ranges)
  // absorbs any such shift a beat after the last change.
  // Returns false when deferred (slide/fade animation still running on
  // the columns element — rects are mid-transition and any delta derived
  // from them is garbage that would jump a whole page).
  const resnapScrollToAnchorLine = useCallback((): boolean => {
    const prose = proseRef.current;
    const viewport = viewportRef.current;
    if (!prose || !viewport) return true;
    const cols = columnsRef.current;
    if (cols && typeof cols.getAnimations === 'function') {
      if (cols.getAnimations().some((a) => a.playState === 'running')) return false;
    }
    const vpRect = viewport.getBoundingClientRect();
    const range = document.createRange();
    range.selectNodeContents(prose);
    const rects = Array.from(range.getClientRects()).filter((r) => r.height > 0);
    if (rects.length === 0) return true;
    // Bottom snap from live rects: viewport height ends exactly at the
    // last fully-visible line's bottom (no next-line peek).
    const pageH = Math.max(1, layoutRef.current.pageHeight || 520);
    const limit = vpRect.top + pageH + 0.5;
    let lastBottom: number | null = null;
    for (const r of rects) {
      if (r.bottom <= limit) lastBottom = r.bottom;
    }
    if (lastBottom !== null) {
      const snappedH = Math.max(1, lastBottom - vpRect.top);
      setVisibleHeightPx((prev) => (Math.abs(prev - snappedH) < 0.5 ? prev : snappedH));
    }
    // Top align: at the chapter start (scroll 0) the first line sits
    // below the viewport top by its collapsed top margin — leave it.
    // Mid-chapter, align the first visible line exactly to the viewport
    // top so the previous line's bottom sliver is clipped away instead
    // of showing as a cut half-line above it.
    if (scrollPxRef.current <= 0) return true;
    const targetTopWin = vpRect.top;
    const first = rects.find((r) => r.bottom > targetTopWin + 0.5);
    if (!first) return true;
    const delta = first.top - targetTopWin;
    if (Math.abs(delta) > 0.5) {
      setAnimateSlide(false);
      setScrollPx(Math.max(0, scrollPxRef.current + delta));
    }
    return true;
  }, [setScrollPx]);

  useEffect(() => {
    if (layoutGen === 0) return;
    resnapScrollToAnchorLine();
    // Only on layout generation changes (fonts/images settling).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [layoutGen]);

  // Settle re-alignment runs on layout changes only (size/font/image
  // settling) — NOT on scrollPx changes: re-aligning 450ms after every
  // turn produced a visible half-second-late jerk as the correction
  // landed after the slide animation had already presented the page.
  // Turns themselves land by bottom-snapped steps on ranges measured at
  // turn time, so no post-turn adjustment is needed in the common case.
  useEffect(() => {
    if (!layout.measured) return;
    let retryTimer: number | null = null;
    const tryResnap = () => {
      // Animation still running: retry shortly instead of aligning
      // against mid-transition rects.
      if (!resnapScrollToAnchorLine()) {
        retryTimer = window.setTimeout(tryResnap, 150);
      }
    };
    const timer = window.setTimeout(tryResnap, 450);
    return () => {
      window.clearTimeout(timer);
      if (retryTimer !== null) window.clearTimeout(retryTimer);
    };
  }, [layoutGen, layout.pageWidth, layout.pageHeight, fontSize, chapter.chapterIndex, layout.measured, resnapScrollToAnchorLine]);

  const emitCurrentLocation = useCallback(() => {
    const count = Math.max(1, totalPagesRef.current);
    const pageH = Math.max(1, layoutRef.current.pageHeight || 520);
    const idx = Math.min(count - 1, Math.max(0, Math.floor(scrollPxRef.current / pageH)));
    const fraction = pageFraction();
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
  }, [captureCurrentAnchor, chapter, metrics, onLocationChange, pageFraction]);

  // Emit location update & capture ReadingAnchor on settled page change.
  useEffect(() => {
    if (!layout.measured) return;
    emitCurrentLocation();
  }, [layout.measured, scrollPx, totalPages, emitCurrentLocation]);

  // A new chapter always starts at its first page top.
  useEffect(() => {
    cancelLayoutSnapshot();
    setScrollPx(0);
  }, [chapter.chapterIndex, cancelLayoutSnapshot, setScrollPx]);

  /**
   * Applies an absolute pixel position (from chapter start), snapped to a
   * line top. Returns whether a chapter boundary was crossed.
   */
  const applyScrollPx = useCallback(
    (targetPx: number): { crossed: boolean } => {
      // Explicit user movement supersedes any in-flight layout preservation
      // and the initial navigation target's pending anchor.
      cancelLayoutSnapshot();
      pendingAnchorRef.current = null;
      const contentH = getContentHeight();
      const cur = scrollPxRef.current;
      if (targetPx < 0) {
        if (cur <= 0) {
          if (chapter.chapterIndex > 0) {
            onRequestChapter(chapter.chapterIndex - 1, true);
          }
          return { crossed: true };
        }
        setScrollPx(0);
        return { crossed: false };
      }
      const requestNext = (): { crossed: boolean } => {
        if (chapter.chapterIndex < book.chapterCount - 1) {
          onRequestChapter(chapter.chapterIndex + 1, false);
        }
        return { crossed: true };
      };
      if (targetPx > contentH) {
        const snappedEnd = snapDownPx(contentH);
        if (snappedEnd > cur) {
          setScrollPx(snappedEnd);
          return { crossed: false };
        }
        return requestNext();
      }
      const snapped = snapDownPx(targetPx);
      // Already at the last line top and trying to move further: cross into
      // the next chapter instead of sticking at the chapter end forever.
      // (A mid-chapter no-op snap — e.g. a one-line step smaller than the
      // line pitch including margins — must NOT cross chapters.)
      if (snapped === cur && targetPx > cur && cur >= snapDownPx(contentH) - 0.5) {
        return requestNext();
      }
      setScrollPx(snapped);
      return { crossed: false };
    },
    [book.chapterCount, chapter.chapterIndex, onRequestChapter, cancelLayoutSnapshot, getContentHeight, snapDownPx, setScrollPx]
  );

  const stepLine = useCallback(
    (deltaLines: number) => {
      setAnimateSlide(false);
      const locked = measureLineHeightPx() ?? lineHeightRef.current;
      lineHeightRef.current = locked;
      // Step by whole lines via the line-top cache when available: pixel
      // steps of one line height can land inside the same line (paragraph
      // margins make the pitch larger than the line height).
      const tops = getLineTops();
      if (tops.length > 0) {
        const curIdx = Math.max(0, lineIndexAtOrBefore(scrollPxRef.current));
        const targetIdx = Math.max(0, Math.min(tops.length - 1, curIdx + deltaLines));
        if (targetIdx !== curIdx) {
          applyScrollPx(tops[targetIdx]!);
          return;
        }
        // At the first/last line: fall through to the pixel path so the
        // chapter-boundary crossing logic fires.
      }
      applyScrollPx(scrollPxRef.current + deltaLines * locked);
    },
    [applyScrollPx, measureLineHeightPx, getLineTops, lineIndexAtOrBefore]
  );

  const turnPage = useCallback(
    (direction: 'prev' | 'next') => {
      pendingAnchorRef.current = null;
      const pageH = Math.max(1, layoutRef.current.pageHeight || 520);
      const cur = scrollPxRef.current;
      if (direction === 'prev' && cur <= 0) {
        if (chapter.chapterIndex > 0) {
          onRequestChapter(chapter.chapterIndex - 1, true);
        }
        return;
      }
      // Boundary: if this page already reaches the chapter end (the last
      // line is visible), the next turn crosses into the next chapter —
      // it must not re-open a page containing only the final line(s).
      if (direction === 'next') {
        const { bottoms } = getLineRanges();
        const lastBottom = bottoms.length > 0 ? bottoms[bottoms.length - 1]! : getContentHeight();
        if (cur + pageH >= lastBottom - 0.5) {
          if (chapter.chapterIndex < book.chapterCount - 1) {
            onRequestChapter(chapter.chapterIndex + 1, false);
          }
          return;
        }
      }
      // One screenful from the current position, snapped to a line top so
      // the page always starts at a whole line; animation triggers only
      // when the derived page actually changes. The last page is a regular
      // screenful step past the previous page start — it shows the final
      // lines at the top with empty space below, NOT clamped so the chapter
      // end sits at the viewport bottom.
      const target = direction === 'next' ? forwardPageStartPx(cur, pageH) : pageStartBeforePx(cur, pageH);
      // Snapped target not past the current position (already on the final
      // partial page): cross into the next chapter instead of sticking.
      if (direction === 'next' && target <= cur) {
        if (chapter.chapterIndex < book.chapterCount - 1) {
          onRequestChapter(chapter.chapterIndex + 1, false);
        }
        return;
      }
      const prevPage = Math.floor(cur / pageH);
      const { crossed } = applyScrollPx(target);
      if (crossed) return;
      const newPage = Math.floor(scrollPxRef.current / pageH);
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
    [animation, applyScrollPx, book.chapterCount, chapter.chapterIndex, getContentHeight, getLineRanges, onRequestChapter, forwardPageStartPx, pageStartBeforePx]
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
          lineDragRef.current = {
            startY: t0.clientY,
            startScrollPx: scrollPxRef.current,
          };
        }
        if (lineDragRef.current) {
          e.preventDefault();
          setAnimateSlide(false);
          const lh = Math.max(1, lineHeightRef.current);
          const targetPx =
            lineDragRef.current.startScrollPx +
            Math.round((lineDragRef.current.startY - t0.clientY) / lh) * lh;
          const { crossed } = applyScrollPx(targetPx);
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
            height: `${visibleHeightPx}px`,
            clipPath: layout.topClipPx > 0 ? `inset(${layout.topClipPx}px 0 0 0)` : undefined,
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
              transform: `translate3d(0px, ${-Math.round(scrollPx * 100) / 100}px, 0)`,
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
