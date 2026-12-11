import { useCallback, useEffect, useLayoutEffect, useRef } from 'preact/hooks';
import { useI18n } from '@/i18n';
import {
  buildAnchorFromBlock,
  captureVerticalAnchor,

} from '@/reader/anchor';
import { hydrateChapterImages } from '@/reader/chapterLoader';
import { type BookChapterMetrics, computeGlobalPercent, getChapterVirtualPage } from '@/reader/chapterMetrics';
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
  const mountedRef = useRef(true);
  const userScrollIntentRef = useRef(0);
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

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Scroll-gesture intent (wheel, touch/pointer drag, tap-turn inside the
  // viewport, scroll keys) cancels the landing retry loop below so it
  // never fights the user's own scrolling right after a mode switch.
  useEffect(() => {
    const mark = () => {
      userScrollIntentRef.current = Date.now();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'PageDown' || e.key === 'PageUp' || e.key === ' ') {
        mark();
      }
    };
    let downPos: { x: number; y: number } | null = null;
    const onPointerDown = (e: PointerEvent) => {
      downPos = { x: e.clientX, y: e.clientY };
    };
    const onPointerMove = (e: PointerEvent) => {
      if (downPos && Math.hypot(e.clientX - downPos.x, e.clientY - downPos.y) > 10) mark();
    };
    const onPointerEnd = (e: PointerEvent) => {
      if (downPos && (e.target as Element | null)?.closest?.('[data-testid="chapter-scroll-reader"]')) {
        mark();
      }
      downPos = null;
    };
    window.addEventListener('wheel', mark, { passive: true });
    window.addEventListener('touchmove', mark, { passive: true });
    window.addEventListener('pointerdown', onPointerDown, { passive: true });
    window.addEventListener('pointermove', onPointerMove, { passive: true });
    window.addEventListener('pointerup', onPointerEnd, { passive: true });
    window.addEventListener('pointercancel', onPointerEnd, { passive: true });
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('wheel', mark);
      window.removeEventListener('touchmove', mark);
      window.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerEnd);
      window.removeEventListener('pointercancel', onPointerEnd);
      window.removeEventListener('keydown', onKey);
    };
  }, []);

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
      globalPercent,
      pageInChapter: virtualPage.page,
      totalPagesInChapter: virtualPage.total,
      anchor,
    });
  }, [captureCurrentAnchor, chapter, metrics, onLocationChange]);

  useLayoutEffect(() => {
    const scroller = scrollerRef.current;
    const prose = proseRef.current;
    if (!scroller) return;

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
      // mount), so an immediate scroll can be clamped; the top chrome
      // inset is measured in a parent layout effect after this one, so a
      // desired computed with inset 0 must be re-applied once the real
      // inset lands; and the browser's native post-layout adjustment can
      // teleport the scroll back to 0 a few frames after an early stable
      // pair (the anchor was picked at scroll 0 during mount). So keep
      // re-applying while the scroll does not stick, the desired keeps
      // changing, or fewer than 20 consecutive attempts found the scroll
      // already sitting at a stable desired (any teleport resets the
      // count via the stick check and gets re-applied next frame).
      let attempts = 0;
      let lastDesired: number | null = null;
      let stableCount = 0;
      const loopStartedAt = Date.now();
      const watchUntil = loopStartedAt + 10000;
      const startSy = getDocumentScrollY();
      const applyTarget = () => {
        // The retry chain deliberately survives effect cleanups: this
        // effect reruns on every location emit (dep changes), and
        // cancelling the chain there killed the landing after the first
        // stable pair — the rerun then skipped re-applying because the
        // revision was already marked applied. The chain stops only on
        // unmount, a superseding revision, or user scroll intent. After
        // the landing stabilizes it keeps watching for ~10s: the
        // browser's native adjustment can teleport the scroll back to 0
        // (the mount-time position) on late layout changes, and the next
        // attempt simply re-applies the recomputed desired.
        if (!mountedRef.current) return;
        if (appliedRevisionRef.current !== initialTarget.revision) return;
        if (userScrollIntentRef.current > loopStartedAt) return;
        const desired = computeDesired();
        if (desired === null) return;
        // Watch phase (landing already stable): only re-apply on the
        // native teleport signature — the scroll snapped back to the
        // loop's start position. Ordinary scrolling (user gestures via
        // intent listeners above, or programmatic scrolls elsewhere)
        // must not be fought for the whole watch window.
        if (stableCount >= 20) {
          const sy = getDocumentScrollY();
          const teleported = Math.abs(sy - startSy) <= 2 && Math.abs(sy - desired) > 2;
          if (!teleported) {
            if (Date.now() > watchUntil) return;
            if (attempts++ < 1800) requestAnimationFrame(applyTarget);
            return;
          }
          stableCount = 0;
        }
        setDocumentScrollY(desired);
        lastScrollTopRef.current = getDocumentScrollY();
        const sticks = Math.abs(getDocumentScrollY() - desired) <= 2;
        const stable = lastDesired !== null && Math.abs(desired - lastDesired) <= 2;
        lastDesired = desired;
        stableCount = sticks && stable ? stableCount + 1 : 0;
        const now = Date.now();
        if (stableCount >= 20 && now > watchUntil) return;
        if (now > loopStartedAt + 30000) return;
        if (attempts++ < 1800) {
          requestAnimationFrame(applyTarget);
        }
      };
      applyTarget();
    }

    emitCurrentLocation();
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
