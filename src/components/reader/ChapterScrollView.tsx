import { useCallback, useEffect, useLayoutEffect, useRef } from 'preact/hooks';
import { useI18n } from '@/i18n';
import { buildAnchorFromBlock, captureVerticalAnchor } from '@/reader/anchor';
import { hydrateChapterImages } from '@/reader/chapterLoader';
import {
  type BookChapterMetrics,
  computeGlobalPercent,
  getChapterVirtualPage,
} from '@/reader/chapterMetrics';
import {
  getDocumentMaxScroll,
  getDocumentScrollY,
  getDocumentViewportHeight,
  scrollDocumentBy,
  setDocumentScrollY,
} from '@/reader/scrollChrome';
import {
  isInteractiveOrSelectionTap,
  isTouchOrMobileViewport,
  resolveScrollViewportTapZone,
} from '@/reader/tapZones';
import { useTouchLongPressSelection } from '@/reader/useTouchLongPressSelection';
import type { BookMetadata, ChapterRecord, ReadingAnchor } from '@/types/book';
import type { PageTurnAnimation, ReaderLocationUpdate, TapZoneKey } from '@/types/reader';
import { measureReaderTarget, type PaginatedTarget } from './PaginatedView';
import { retainedScrollAnchor, useScrollIntent } from './useScrollIntent';

export interface ChapterScrollViewProps {
  book: BookMetadata;
  chapter: ChapterRecord;
  metrics: BookChapterMetrics;
  fontSize: number;
  animation?: PageTurnAnimation;
  enableTapZones?: boolean;
  initialTarget: PaginatedTarget;
  turnRequest: { direction: 'prev' | 'next'; seq: number } | null;
  onRequestChapter: (targetChapterIndex: number, targetEnd: boolean) => void;
  onLocationChange: (loc: ReaderLocationUpdate) => void;
  onOpenFootnote: (noteId: string) => void;
  onTapZone?: (zone: TapZoneKey) => void;
  anchorCaptureRef?: { current: (() => ReadingAnchor | null) | null };
  onScrollDelta?: (deltaY: number, scrollTop: number) => void;
  getTopChromeInset?: () => number;
  getBottomChromeInset?: () => number;
}

export function ChapterScrollView({
  book,
  chapter,
  metrics,
  fontSize,
  animation = 'slide',
  enableTapZones = true,
  initialTarget,
  turnRequest,
  onRequestChapter,
  onLocationChange,
  onOpenFootnote,
  onTapZone,
  anchorCaptureRef,
  onScrollDelta,
  getTopChromeInset,
  getBottomChromeInset,
}: ChapterScrollViewProps) {
  const { t } = useI18n();
  const scrollerRef = useRef<HTMLDivElement>(null);
  const proseRef = useRef<HTMLDivElement>(null);
  const appliedRevisionRef = useRef(-1);
  const scrollTargetRef = useRef<PaginatedTarget | null>(null);
  const alignmentFrameRef = useRef<number | null>(null);
  const rafPendingRef = useRef<number | null>(null);
  const lastScrollTopRef = useRef(0);
  const touchTapRef = useRef({ x: 0, y: 0, moved: false, multi: false });
  const suppressClickUntilRef = useRef(0);
  const longPress = useTouchLongPressSelection(proseRef);

  const captureCurrentAnchor = useCallback((): ReadingAnchor | null => {
    const retained = retainedScrollAnchor(
      scrollTargetRef.current,
      lastScrollTopRef.current,
      book.format === 'txt'
    );
    if (retained) return retained;
    const prose = proseRef.current;
    const scroller = scrollerRef.current;
    if (!scroller) return null;

    const maxScroll = getDocumentMaxScroll();
    const scrollY = getDocumentScrollY();
    const fraction = maxScroll <= 2 ? 0 : Math.max(0, Math.min(1, scrollY / maxScroll));
    const globalPercent = computeGlobalPercent(metrics, chapter.chapterIndex, fraction);

    if (prose) {
      const inset = getTopChromeInset?.() ?? 0;
      const topY = Math.max(inset, scroller.getBoundingClientRect().top);
      return captureVerticalAnchor(prose, topY, chapter, globalPercent);
    }
    return buildAnchorFromBlock(chapter, document.createElement('div'), 0, globalPercent);
  }, [book.format, chapter, getTopChromeInset, metrics]);

  const cancelTarget = useCallback(() => {
    scrollTargetRef.current = null;
  }, []);
  useScrollIntent(scrollerRef, cancelTarget);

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
    const scroller = scrollerRef.current;
    if (!scroller) return;

    const maxScroll = getDocumentMaxScroll();
    const scrollY = getDocumentScrollY();
    const fraction = maxScroll <= 2 ? 0 : Math.max(0, Math.min(1, scrollY / maxScroll));
    const globalPercent = computeGlobalPercent(metrics, chapter.chapterIndex, fraction);
    const anchor =
      captureCurrentAnchor() ??
      buildAnchorFromBlock(chapter, document.createElement('div'), 0, globalPercent);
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
  }, [captureCurrentAnchor, chapter, metrics, onLocationChange]);

  const emitLocationRef = useRef(emitCurrentLocation);
  emitLocationRef.current = emitCurrentLocation;

  const alignTarget = useCallback(() => {
    const target = scrollTargetRef.current;
    const scroller = scrollerRef.current;
    const prose = proseRef.current;
    if (!target || !scroller || !prose) return;

    const current = getDocumentScrollY();
    const maxScroll = getDocumentMaxScroll();
    let desired = 0;
    if (target.kind === 'end') {
      desired = maxScroll;
    } else if (target.kind === 'fraction') {
      desired = Math.round(Math.max(0, Math.min(1, target.fraction ?? 0)) * maxScroll);
    } else if (target.kind === 'anchor' || target.kind === 'fragment') {
      const rect = measureReaderTarget(prose, target);
      const visibleTop = Math.max(getTopChromeInset?.() ?? 0, scroller.getBoundingClientRect().top);
      if (rect) desired = Math.max(0, current + rect.top - visibleTop);
    }
    if (Math.abs(desired - current) > 1) setDocumentScrollY(desired);
    lastScrollTopRef.current = getDocumentScrollY();
    emitLocationRef.current();
  }, [getTopChromeInset]);
  const alignTargetRef = useRef(alignTarget);
  alignTargetRef.current = alignTarget;

  // Wait for parent layout and coalesce resize and image notifications into one frame.
  const scheduleAlignment = useCallback(() => {
    if (!scrollTargetRef.current || alignmentFrameRef.current !== null) return;
    alignmentFrameRef.current = requestAnimationFrame(() => {
      alignmentFrameRef.current = null;
      alignTargetRef.current();
    });
  }, []);

  useLayoutEffect(() => {
    if (
      initialTarget.chapterIndex !== chapter.chapterIndex ||
      appliedRevisionRef.current === initialTarget.revision
    )
      return;
    appliedRevisionRef.current = initialTarget.revision;
    scrollTargetRef.current = initialTarget;
    scheduleAlignment();
  }, [chapter.chapterIndex, initialTarget, scheduleAlignment]);

  useLayoutEffect(() => {
    scheduleAlignment();
  }, [fontSize, scheduleAlignment]);

  useLayoutEffect(() => {
    const scroller = scrollerRef.current;
    if (!scroller) return;
    const observer =
      typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(scheduleAlignment);
    observer?.observe(scroller, { box: 'border-box' });
    window.addEventListener('resize', scheduleAlignment);
    window.visualViewport?.addEventListener('resize', scheduleAlignment);
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', scheduleAlignment);
      window.visualViewport?.removeEventListener('resize', scheduleAlignment);
      if (alignmentFrameRef.current !== null) {
        cancelAnimationFrame(alignmentFrameRef.current);
        alignmentFrameRef.current = null;
      }
    };
  }, [scheduleAlignment]);

  useEffect(() => {
    const prose = proseRef.current;
    if (!prose) return;
    return hydrateChapterImages(prose, book.pathHash, () => {
      if (scrollTargetRef.current) scheduleAlignment();
      else emitLocationRef.current();
    });
  }, [book.pathHash, chapter, scheduleAlignment]);

  useEffect(() => {
    return () => {
      if (rafPendingRef.current !== null) {
        cancelAnimationFrame(rafPendingRef.current);
      }
    };
  }, []);

  const handledTurnSeqRef = useRef(turnRequest?.seq ?? 0);
  useEffect(() => {
    if (!turnRequest || turnRequest.seq === handledTurnSeqRef.current) return;
    handledTurnSeqRef.current = turnRequest.seq;
    cancelTarget();
    if (!scrollerRef.current) return;
    const viewportH = getDocumentViewportHeight();
    const step = Math.round(viewportH * 0.9);
    const behavior: ScrollBehavior = animation === 'none' ? 'auto' : 'smooth';
    const scrollY = getDocumentScrollY();
    const maxScroll = getDocumentMaxScroll();
    if (turnRequest.direction === 'next') {
      if (scrollY >= maxScroll - 4) {
        if (chapter.chapterIndex < book.chapterCount - 1) {
          onRequestChapter(chapter.chapterIndex + 1, false);
        }
      } else {
        scrollDocumentBy(step, behavior);
      }
    } else {
      if (scrollY <= 4) {
        if (chapter.chapterIndex > 0) {
          onRequestChapter(chapter.chapterIndex - 1, true);
        }
      } else {
        scrollDocumentBy(-step, behavior);
      }
    }
  }, [
    turnRequest,
    animation,
    book.chapterCount,
    chapter.chapterIndex,
    onRequestChapter,
    cancelTarget,
  ]);

  const handleWindowScrollRef = useRef<() => void>(() => {});
  handleWindowScrollRef.current = () => {
    const st = getDocumentScrollY();
    const delta = st - lastScrollTopRef.current;
    lastScrollTopRef.current = st;
    if (delta === 0 && scrollTargetRef.current) return;
    if (delta !== 0) {
      if (alignmentFrameRef.current === null) cancelTarget();
      onScrollDelta?.(delta, st);
    }
    if (rafPendingRef.current !== null) return;
    rafPendingRef.current = requestAnimationFrame(() => {
      rafPendingRef.current = null;
      emitCurrentLocation();
    });
  };

  useEffect(() => {
    const onScroll = () => handleWindowScrollRef.current();
    window.addEventListener('scroll', onScroll, { passive: true });
    return () => window.removeEventListener('scroll', onScroll);
  }, []);

  const handleTouchStart = (e: TouchEvent) => {
    longPress.handleTouchStart(e);
    if (e.touches.length !== 1) {
      touchTapRef.current.multi = true;
      return;
    }
    const t0 = e.touches[0]!;
    touchTapRef.current = { x: t0.clientX, y: t0.clientY, moved: false, multi: false };
  };

  const handleTouchMove = (e: TouchEvent) => {
    longPress.handleTouchMove(e);
    if (touchTapRef.current.moved || e.touches.length !== 1) return;
    const t0 = e.touches[0]!;
    if (Math.hypot(t0.clientX - touchTapRef.current.x, t0.clientY - touchTapRef.current.y) > 10) {
      touchTapRef.current.moved = true;
    }
  };

  const handleTouchEnd = () => {
    longPress.handleTouchEnd();
    if (touchTapRef.current.moved || touchTapRef.current.multi) {
      suppressClickUntilRef.current = Date.now() + 350;
    }
  };

  const handleClick = (e: MouseEvent) => {
    if (e.button !== 0) return;
    const target = e.target as HTMLElement | null;
    const fnLink = target?.closest('a[data-footnote]') as HTMLAnchorElement | null;
    if (fnLink) {
      e.preventDefault();
      e.stopPropagation();
      const rawId = fnLink.getAttribute('data-footnote') ?? '';
      if (rawId) onOpenFootnote(rawId);
      return;
    }
    if (longPress.shouldSuppressTap()) return;
    if (Date.now() < suppressClickUntilRef.current) return;
    if (isInteractiveOrSelectionTap(target)) return;
    if (!enableTapZones || !onTapZone || !isTouchOrMobileViewport()) return;

    const scroller = scrollerRef.current;
    if (!scroller) return;
    const zone = resolveScrollViewportTapZone(
      scroller.getBoundingClientRect(),
      getDocumentViewportHeight(),
      e.clientX,
      e.clientY,
      getTopChromeInset?.() ?? 0,
      getBottomChromeInset?.() ?? 0
    );
    if (zone) onTapZone(zone);
  };

  return (
    <div
      ref={scrollerRef}
      class="chapter-scroll-viewport"
      data-testid="chapter-scroll-reader"
      style={{ '--reader-font-size': `${fontSize}px` }}
      onTouchStart={handleTouchStart}
      onTouchMove={handleTouchMove}
      onTouchEnd={handleTouchEnd}
      onTouchCancel={longPress.handleTouchEnd}
      onClick={handleClick}
    >
      <div class="chapter-scroll-inner">
        {chapter.chapterIndex > 0 && (
          <div class="chapter-nav-strip">
            <button
              type="button"
              class="nav-btn"
              data-testid="scroll-prev-chapter-btn"
              onClick={() => onRequestChapter(chapter.chapterIndex - 1, true)}
            >
              ← {t(book.format === 'txt' ? 'reader.prevText' : 'reader.prevChapter')}
            </button>
          </div>
        )}

        <div
          ref={proseRef}
          class={`reader-prose reader-touch-selectable ${longPress.selectionActive ? 'touch-selection-active' : ''}`}
          data-testid="reader-chapter-content"
          dangerouslySetInnerHTML={{
            __html: chapter.html || `<p data-block="0">${t('reader.emptyChapter')}</p>`,
          }}
        />

        {chapter.chapterIndex < book.chapterCount - 1 && (
          <div class="chapter-nav-strip chapter-nav-strip-bottom">
            <button
              type="button"
              class="primary-btn"
              data-testid="scroll-next-chapter-btn"
              onClick={() => onRequestChapter(chapter.chapterIndex + 1, false)}
            >
              {t(book.format === 'txt' ? 'reader.nextText' : 'reader.nextChapter')} →
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
