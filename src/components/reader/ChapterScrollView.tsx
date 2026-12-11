import { useCallback, useEffect, useLayoutEffect, useRef } from 'preact/hooks';
import { useI18n } from '@/i18n';
import {
  buildAnchorFromBlock,
  captureVerticalAnchor,

} from '@/reader/anchor';
import { hydrateChapterImages } from '@/reader/chapterLoader';
import { type BookChapterMetrics, computeGlobalPercent } from '@/reader/chapterMetrics';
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
  const rafPendingRef = useRef<number | null>(null);
  const lastScrollTopRef = useRef(0);
  const touchTapRef = useRef({ x: 0, y: 0, moved: false, multi: false });
  const suppressClickUntilRef = useRef(0);
  const longPress = useTouchLongPressSelection(proseRef);

  const captureCurrentAnchor = useCallback((): ReadingAnchor | null => {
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
  }, [chapter, getTopChromeInset, metrics]);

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

    onLocationChange({
      chapterIndex: chapter.chapterIndex,
      chapterTitle: chapter.title,
      chapterFraction: fraction,
      globalPercent,
      pageInChapter: 1,
      totalPagesInChapter: 1,
      anchor,
    });
  }, [captureCurrentAnchor, chapter, metrics, onLocationChange]);

  useLayoutEffect(() => {
    const scroller = scrollerRef.current;
    const prose = proseRef.current;
    if (!scroller) return;

    let rafId: number | null = null;
    let cancelled = false;
    if (
      initialTarget.chapterIndex === chapter.chapterIndex &&
      appliedRevisionRef.current !== initialTarget.revision
    ) {
      appliedRevisionRef.current = initialTarget.revision;
      const computeDesired = (): number | null => {
        if (initialTarget.kind === 'end') {
          return getDocumentMaxScroll();
        }
        if (initialTarget.kind === 'fraction') {
          const frac = Math.max(0, Math.min(1, initialTarget.fraction ?? 0));
          return Math.round(frac * getDocumentMaxScroll());
        }
        if ((initialTarget.kind === 'anchor' || initialTarget.kind === 'fragment') && prose) {
          const rect = measureReaderTarget(prose, initialTarget);
          const visibleTop = Math.max(getTopChromeInset?.() ?? 0, scroller.getBoundingClientRect().top);
          return rect ? Math.max(0, getDocumentScrollY() + (rect.top - visibleTop)) : 0;
        }
        return 0;
      };
      // Retry across frames until the desired position is stable: on the
      // switch commit layout is still settling (shell flip, chapter
      // mount), so an immediate scroll can be clamped; and the top
      // chrome inset is measured in a parent layout effect after this
      // one, so a desired computed with inset 0 must be re-applied once
      // the real inset lands (it shifts the landing by the header
      // height — the chapter title otherwise ends up scrolled just
      // under the header). Re-apply while the scroll does not stick OR
      // the desired keeps changing.
      let attempts = 0;
      let lastDesired: number | null = null;
      const applyTarget = () => {
        if (cancelled) return;
        const desired = computeDesired();
        if (desired === null) return;
        setDocumentScrollY(desired);
        lastScrollTopRef.current = getDocumentScrollY();
        const sticks = Math.abs(getDocumentScrollY() - desired) <= 2;
        const stable = lastDesired !== null && Math.abs(desired - lastDesired) <= 2;
        lastDesired = desired;
        if ((!sticks || !stable) && attempts++ < 30) {
          rafId = requestAnimationFrame(applyTarget);
        }
      };
      applyTarget();
    }

    emitCurrentLocation();
    return () => {
      cancelled = true;
      if (rafId !== null) cancelAnimationFrame(rafId);
    };
  }, [chapter, initialTarget, fontSize, emitCurrentLocation, getTopChromeInset]);

  useEffect(() => {
    const prose = proseRef.current;
    if (!prose) return;
    return hydrateChapterImages(prose, book.pathHash, () => {
      emitCurrentLocation();
    });
  }, [book.pathHash, chapter, emitCurrentLocation]);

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
  }, [turnRequest, animation, book.chapterCount, chapter.chapterIndex, onRequestChapter]);

  const handleWindowScrollRef = useRef<() => void>(() => {});
  handleWindowScrollRef.current = () => {
    const st = getDocumentScrollY();
    const delta = st - lastScrollTopRef.current;
    lastScrollTopRef.current = st;
    if (delta !== 0) {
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
              ← {t('reader.prevChapter')}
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
              {t('reader.nextChapter')} →
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
