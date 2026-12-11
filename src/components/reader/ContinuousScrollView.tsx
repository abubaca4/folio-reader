import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { useI18n } from '@/i18n';
import {
  buildAnchorFromBlock,
  captureVerticalAnchor,

} from '@/reader/anchor';
import {
  hydrateChapterImages,
  loadBookChapter,
  prefetchAdjacentChapters,
} from '@/reader/chapterLoader';
import { type BookChapterMetrics, computeGlobalPercent } from '@/reader/chapterMetrics';
import {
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

export interface ContinuousScrollViewProps {
  book: BookMetadata;
  initialChapterIndex: number;
  metrics: BookChapterMetrics;
  fontSize: number;
  animation?: PageTurnAnimation;
  enableTapZones?: boolean;
  initialTarget: PaginatedTarget;
  turnRequest: { direction: 'prev' | 'next'; seq: number } | null;
  onLocationChange: (loc: ReaderLocationUpdate) => void;
  onOpenFootnote: (noteId: string) => void;
  onTapZone?: (zone: TapZoneKey) => void;
  anchorCaptureRef?: { current: (() => ReadingAnchor | null) | null };
  onScrollDelta?: (deltaY: number, scrollTop: number) => void;
  getTopChromeInset?: () => number;
  getBottomChromeInset?: () => number;
}

const DEFAULT_PX_PER_1500_CHARS = 780;

function estimateChapterHeight(metrics: BookChapterMetrics, index: number): number {
  const weight = metrics.weights[index] ?? 1500;
  return Math.max(360, Math.round((weight / 1500) * DEFAULT_PX_PER_1500_CHARS));
}

function MountedChapterSection({
  book,
  chapter,
  onHeightMeasured,
  registerRef,
}: {
  book: BookMetadata;
  chapter: ChapterRecord | undefined;
  chapterIndex: number;
  onHeightMeasured: (chapterIndex: number, height: number) => void;
  registerRef: (el: HTMLElement | null) => void;
}) {
  const { t } = useI18n();
  const sectionRef = useRef<HTMLElement>(null);

  // Callback-ref registration: runs during commit, before layout effects,
  // so the parent's positioning effect sees this section in the same commit
  // it mounts (a passive registration effect landed one commit too late and
  // positioning had to guess with stale rects).
  const setSectionRef = useCallback(
    (el: HTMLElement | null) => {
      sectionRef.current = el;
      registerRef(el);
    },
    [registerRef, chapter]
  );

  // Final occupied-height measure in a LAYOUT cleanup: runs synchronously
  // during commit, before this section is detached and replaced by its
  // spacer, so the recorded height (and the parent's stabilize capture of
  // the active section's top) still describe the pre-eviction layout.
  useLayoutEffect(() => {
    return () => {
      const el = sectionRef.current;
      if (el && chapter) {
        onHeightMeasured(chapter.chapterIndex, measureOccupied(el));
      }
    };
  }, [chapter, onHeightMeasured]);

  // Border-box height is the spacer unit: measuring to the next sibling
  // (including collapsed margins) overshoots when the next section is a
  // loading placeholder or mid-mount, shifting everything below. The
  // ~1-line margin-collapse difference at eviction is absorbed by the
  // anchor stabilizer in the same commit.
  const measureOccupied = (el: HTMLElement): number => el.offsetHeight;

  useEffect(() => {
    const el = sectionRef.current;
    if (!el || !chapter) return;

    const cleanupImages = hydrateChapterImages(el, book.pathHash, () => {
      if (sectionRef.current) {
        onHeightMeasured(chapter.chapterIndex, measureOccupied(sectionRef.current));
      }
    });

    onHeightMeasured(chapter.chapterIndex, measureOccupied(el));
    if (typeof ResizeObserver === 'undefined') {
      return () => {
        if (sectionRef.current) {
          onHeightMeasured(chapter.chapterIndex, measureOccupied(sectionRef.current));
        }
        cleanupImages();
      };
    }

    const ro = new ResizeObserver(() => {
      if (sectionRef.current) {
        onHeightMeasured(chapter.chapterIndex, measureOccupied(sectionRef.current));
      }
    });
    ro.observe(el);

    return () => {
      // Final measure before unmount: the spacer replacing this section
      // (window eviction) must use the height the content actually occupied
      // at eviction time, not an earlier ResizeObserver sample taken before
      // fonts/images settled — otherwise everything below shifts by the
      // difference (visible jerk when crossing chapter boundaries).
      if (sectionRef.current) {
        onHeightMeasured(chapter.chapterIndex, measureOccupied(sectionRef.current));
      }
      cleanupImages();
      ro.disconnect();
    };
  }, [book.pathHash, chapter, onHeightMeasured]);

  if (!chapter) {
    return (
      <section ref={setSectionRef} class="continuous-chapter continuous-chapter-loading">
        <p class="muted">{t('reader.loadingChapter')}</p>
      </section>
    );
  }

  return (
    <section
      ref={setSectionRef}
      class="continuous-chapter"
      data-continuous-chapter={chapter.chapterIndex}
    >
      <div
        class="reader-prose"
        data-testid={chapter.chapterIndex !== undefined ? `continuous-prose-${chapter.chapterIndex}` : undefined}
        dangerouslySetInnerHTML={{
          __html: chapter.html || `<p data-block="0">${t('reader.emptyChapter')}</p>`,
        }}
      />
    </section>
  );
}

export function ContinuousScrollView({
  book,
  initialChapterIndex,
  metrics,
  fontSize,
  animation = 'slide',
  enableTapZones = true,
  initialTarget,
  turnRequest,
  onLocationChange,
  onOpenFootnote,
  onTapZone,
  anchorCaptureRef,
  onScrollDelta,
  getTopChromeInset,
  getBottomChromeInset,
}: ContinuousScrollViewProps) {
  const scrollerRef = useRef<HTMLDivElement>(null);
  const [activeChapterIndex, setActiveChapterIndex] = useState(initialChapterIndex);
  const [loadedChapters, setLoadedChapters] = useState<Map<number, ChapterRecord>>(() => new Map());
  const [heightsVersion, setHeightsVersion] = useState(0);

  const measuredHeightsRef = useRef<Map<number, number>>(new Map());
  const sectionRefs = useRef<Map<number, HTMLElement>>(new Map());
  const loadedChaptersRef = useRef<Map<number, ChapterRecord>>(new Map());
  const pendingStableDesiredRef = useRef<number | null>(null);
  const appliedRevisionRef = useRef(-1);
  const pendingScrollTargetRef = useRef<PaginatedTarget | null>(null);
  const anchorStabilizeRef = useRef<{ chapterIndex: number; prevTop: number } | null>(null);
  const rafPendingRef = useRef<number | null>(null);
  const loadingSetRef = useRef<Set<number>>(new Set());
  const lastScrollTopRef = useRef(0);
  const touchTapRef = useRef<{ x: number; y: number; moved: boolean; multi: boolean }>({
    x: 0,
    y: 0,
    moved: false,
    multi: false,
  });
  const suppressClickUntilRef = useRef(0);
  const longPress = useTouchLongPressSelection(scrollerRef);

  loadedChaptersRef.current = loadedChapters;

  // Stable per-chapter ref callbacks (callback refs must not change identity
  // every render, or Preact detaches/reattaches them each commit).
  const registerRefCacheRef = useRef(new Map<number, (el: HTMLElement | null) => void>());
  const registerRefFor = useCallback((idx: number): ((el: HTMLElement | null) => void) => {
    let fn = registerRefCacheRef.current.get(idx);
    if (!fn) {
      fn = (el: HTMLElement | null) => {
        if (el) sectionRefs.current.set(idx, el);
        else sectionRefs.current.delete(idx);
      };
      registerRefCacheRef.current.set(idx, fn);
    }
    return fn;
  }, []);

  // Synchronously register pending target revision during render so no frame or scroll event
  // can overwrite activeChapterIndex while chapters are loading asynchronously.
  let effectiveActiveChapter = activeChapterIndex;
  if (appliedRevisionRef.current !== initialTarget.revision) {
    appliedRevisionRef.current = initialTarget.revision;
    pendingScrollTargetRef.current = initialTarget;
    pendingStableDesiredRef.current = null;
    anchorStabilizeRef.current = null;
    effectiveActiveChapter = initialChapterIndex;
    if (activeChapterIndex !== initialChapterIndex) {
      setActiveChapterIndex(initialChapterIndex);
    }
  }

  const windowStart = Math.max(0, effectiveActiveChapter - 1);
  const windowEnd = Math.min(Math.max(0, book.chapterCount - 1), effectiveActiveChapter + 1);

  // Guarantee the render-phase sync above actually lands in state: if a
  // render-phase update is dropped by the framework, activeChapterIndex
  // would stay behind forever (revision already consumed, window stuck at
  // the old chapters while ReaderView shows the target chapter). While a
  // navigation target is pending, converge state to the prop in a layout
  // effect; free scrolling (pending cleared) is unaffected.
  useLayoutEffect(() => {
    if (
      pendingScrollTargetRef.current !== null &&
      pendingScrollTargetRef.current.chapterIndex === initialChapterIndex &&
      activeChapterIndex !== initialChapterIndex
    ) {
      setActiveChapterIndex(initialChapterIndex);
    }
  }, [activeChapterIndex, initialChapterIndex]);

  const getChapterHeight = useCallback(
    (idx: number) => measuredHeightsRef.current.get(idx) ?? estimateChapterHeight(metrics, idx),
    [metrics]
  );

  // Sum heights cleanly for spacer divs outside [windowStart .. windowEnd].
  let topSpacerHeight = 0;
  for (let i = 0; i < windowStart; i++) {
    topSpacerHeight += getChapterHeight(i);
  }
  let bottomSpacerHeight = 0;
  for (let i = windowEnd + 1; i < book.chapterCount; i++) {
    bottomSpacerHeight += getChapterHeight(i);
  }

  // Reset per-book measurement caches when book changes.
  useEffect(() => {
    measuredHeightsRef.current.clear();
    sectionRefs.current.clear();
    loadingSetRef.current.clear();
    loadedChaptersRef.current = new Map();
    setLoadedChapters(new Map());
  }, [book.pathHash]);

  // Load window chapters [windowStart .. windowEnd] and evict distant chapters from React state.
  useEffect(() => {
    let active = true;
    for (let idx = windowStart; idx <= windowEnd; idx++) {
      if (loadedChaptersRef.current.has(idx) || loadingSetRef.current.has(idx)) {
        continue;
      }
      loadingSetRef.current.add(idx);
      void loadBookChapter(book, idx)
        .then((rec) => {
          loadingSetRef.current.delete(idx);
          if (!active || !rec) return;
          if (pendingScrollTargetRef.current === null && idx < effectiveActiveChapter) {
            const activeEl = sectionRefs.current.get(effectiveActiveChapter);
            if (activeEl) {
              anchorStabilizeRef.current = {
                chapterIndex: effectiveActiveChapter,
                prevTop: activeEl.getBoundingClientRect().top,
              };
            }
          }
          setLoadedChapters((prev) => {
            const next = new Map<number, ChapterRecord>();
            for (const [k, v] of prev.entries()) {
              if (Math.abs(k - effectiveActiveChapter) <= 3) {
                next.set(k, v);
              }
            }
            next.set(idx, rec);
            loadedChaptersRef.current = next;
            return next;
          });
        })
        .catch(() => {
          loadingSetRef.current.delete(idx);
          // The pending target chapter itself failed to load: release it so
          // scroll probing is not suppressed forever.
          if (pendingScrollTargetRef.current?.chapterIndex === idx) {
            pendingScrollTargetRef.current = null;
            pendingStableDesiredRef.current = null;
          }
        });
    }

    prefetchAdjacentChapters(book, effectiveActiveChapter);

    return () => {
      active = false;
      // Clear pending loading flags for unmounted/cancelled requests so retries succeed cleanly.
      loadingSetRef.current.clear();
    };
  }, [book, effectiveActiveChapter, windowStart, windowEnd]);

  const emitLocation = useCallback(
    (targetIdx: number) => {
      const scroller = scrollerRef.current;
      const sectionEl = sectionRefs.current.get(targetIdx);
      const chapter = loadedChapters.get(targetIdx);
      if (!scroller || !chapter) return;

      const visibleTop = Math.max(getTopChromeInset?.() ?? 0, scroller.getBoundingClientRect().top);
      let fraction = 0;
      if (sectionEl) {
        const sRect = sectionEl.getBoundingClientRect();
        const scrollable = Math.max(1, sRect.height);
        fraction = Math.max(0, Math.min(1, (visibleTop - sRect.top) / scrollable));
      }

      const globalPercent = computeGlobalPercent(metrics, targetIdx, fraction);
      const anchor: ReadingAnchor = sectionEl
        ? captureVerticalAnchor(sectionEl, visibleTop, chapter, globalPercent)
        : buildAnchorFromBlock(chapter, document.createElement('div'), 0, globalPercent);

      onLocationChange({
        chapterIndex: targetIdx,
        chapterTitle: chapter.title,
        chapterFraction: fraction,
        globalPercent,
        pageInChapter: 1,
        totalPagesInChapter: 1,
        anchor,
      });
    },
    [getTopChromeInset, loadedChapters, metrics, onLocationChange]
  );

  const captureCurrentAnchor = useCallback((): ReadingAnchor | null => {
    const scroller = scrollerRef.current;
    if (!scroller) {
      return pendingScrollTargetRef.current?.anchor ?? null;
    }

    const viewportH = getDocumentViewportHeight();
    const visibleTop = Math.max(getTopChromeInset?.() ?? 0, scroller.getBoundingClientRect().top);
    const probeY = visibleTop + Math.min(40, Math.max(8, viewportH * 0.1));

    let matchedIdx: number | null = null;
    for (let i = windowStart; i <= windowEnd; i++) {
      const el = sectionRefs.current.get(i);
      if (!el) continue;
      const r = el.getBoundingClientRect();
      if (r.top <= probeY && r.bottom >= visibleTop + 4) {
        matchedIdx = i;
        break;
      }
      if (matchedIdx === null && r.bottom > visibleTop + 4) {
        matchedIdx = i;
      }
    }

    const targetIdx = matchedIdx ?? activeChapterIndex;
    const sectionEl = sectionRefs.current.get(targetIdx);
    const targetChapter = loadedChaptersRef.current.get(targetIdx);
    if (!sectionEl || !targetChapter) {
      return pendingScrollTargetRef.current?.anchor ?? null;
    }

    const sRect = sectionEl.getBoundingClientRect();
    const fraction = Math.max(0, Math.min(1, (visibleTop - sRect.top) / Math.max(1, sRect.height)));
    const globalPercent = computeGlobalPercent(metrics, targetIdx, fraction);
    return captureVerticalAnchor(sectionEl, visibleTop, targetChapter, globalPercent);
  }, [activeChapterIndex, getTopChromeInset, metrics, windowStart, windowEnd]);

  useLayoutEffect(() => {
    if (!anchorCaptureRef) return;
    anchorCaptureRef.current = captureCurrentAnchor;
    return () => {
      if (anchorCaptureRef.current === captureCurrentAnchor) {
        anchorCaptureRef.current = null;
      }
    };
  }, [anchorCaptureRef, captureCurrentAnchor]);

  // Target positioning when chapter window updates (bounded dependencies to prevent setLocation loops).
  useLayoutEffect(() => {
    const scroller = scrollerRef.current;
    if (!scroller) return;

    let rafId: number | null = null;
    let cancelled = false;
    const applyPending = (attempts: number): void => {
      if (cancelled) return;
      const pending = pendingScrollTargetRef.current;
      if (!pending) return;

      const targetChapter = loadedChapters.get(activeChapterIndex);
      const sectionEl = sectionRefs.current.get(activeChapterIndex);
      if (!targetChapter || !sectionEl) {
        // Waiting phase (continuous mode only; chapter-scroll has no window
        // to load): do NOT burn attempts here. The loadedChapters dep
        // re-runs this effect when the chapter arrives, and sections are
        // registered via callback refs in the same commit. A failed load
        // releases the target from the load effect's catch handler.
        return;
      }

      anchorStabilizeRef.current = null;
      const viewportH = getDocumentViewportHeight();
      const scrollY = getDocumentScrollY();
      const visibleTop = Math.max(getTopChromeInset?.() ?? 0, scroller.getBoundingClientRect().top);
      let desired: number;
      if (pending.kind === 'end') {
        const sRect = sectionEl.getBoundingClientRect();
        desired = Math.max(0, scrollY + (sRect.bottom - viewportH));
      } else if (pending.kind === 'fraction') {
        const sRect = sectionEl.getBoundingClientRect();
        const frac = Math.max(0, Math.min(1, pending.fraction ?? 0));
        const offset = frac * Math.max(0, sRect.height - viewportH * 0.5);
        desired = Math.max(0, scrollY + (sRect.top - visibleTop) + offset);
      } else if (pending.kind === 'anchor' || pending.kind === 'fragment') {
        const rect = measureReaderTarget(sectionEl, pending);
        if (rect) {
          desired = Math.max(0, scrollY + (rect.top - visibleTop));
        } else {
          const sRect = sectionEl.getBoundingClientRect();
          desired = Math.max(0, scrollY + (sRect.top - visibleTop));
        }
      } else {
        const sRect = sectionEl.getBoundingClientRect();
        desired = Math.max(0, scrollY + (sRect.top - visibleTop));
      }
      setDocumentScrollY(desired);
      lastScrollTopRef.current = getDocumentScrollY();

      // The app shell flips to document-scroll via a passive effect after
      // this layout effect on mode switches; an immediate scroll can be
      // clamped to the old position. Re-apply across frames until it sticks
      // (recomputing from fresh rects each attempt keeps it self-correcting).
      if (Math.abs(getDocumentScrollY() - desired) > 2 && attempts < 15) {
        rafId = requestAnimationFrame(() => applyPending(attempts + 1));
        return;
      }

      // Clear the pending target only once the landing is stable: two
      // consecutive applies (across frames / height refinements) computing
      // the same desired position. Earlier chapters finishing after the
      // target chapter keep changing heights (and thus the desired scroll)
      // until they settle; clearing on first reach — or on a pre-existing
      // "settled" mark from an earlier visit to those chapters — let the
      // scroll probe revert the active chapter to the wrong place.
      const prevDesired = pendingStableDesiredRef.current;
      if (prevDesired !== null && Math.abs(desired - prevDesired) <= 2) {
        pendingScrollTargetRef.current = null;
        pendingStableDesiredRef.current = null;
      } else {
        pendingStableDesiredRef.current = desired;
        if (attempts < 30) {
          rafId = requestAnimationFrame(() => applyPending(attempts + 1));
          emitLocation(activeChapterIndex);
          return;
        }
        // Heights kept shifting past the budget: release the target so
        // free scrolling is not suppressed forever.
        pendingScrollTargetRef.current = null;
        pendingStableDesiredRef.current = null;
      }
      emitLocation(activeChapterIndex);
    };
    applyPending(0);
    return () => {
      cancelled = true;
      if (rafId !== null) cancelAnimationFrame(rafId);
    };
  }, [activeChapterIndex, loadedChapters, windowStart, initialTarget, emitLocation, getTopChromeInset, heightsVersion]);

  // Keep the user's current active section pinned visually when chapters/heights change above it.
  useLayoutEffect(() => {
    if (pendingScrollTargetRef.current !== null) return;
    const scroller = scrollerRef.current;
    const stab = anchorStabilizeRef.current;
    if (!scroller || !stab) return;
    anchorStabilizeRef.current = null;
    const el = sectionRefs.current.get(stab.chapterIndex);
    if (el) {
      const newTop = el.getBoundingClientRect().top;
      const delta = newTop - stab.prevTop;
      if (Math.abs(delta) > 1) {
        setDocumentScrollY(getDocumentScrollY() + delta);
        lastScrollTopRef.current = getDocumentScrollY();
      }
    }
  });

  const handleHeightMeasured = useCallback(
    (idx: number, height: number) => {
      const prev = measuredHeightsRef.current.get(idx);
      if (prev === height || height <= 0) return;
      measuredHeightsRef.current.set(idx, height);
      if (pendingScrollTargetRef.current === null && idx < activeChapterIndex) {
        const activeEl = sectionRefs.current.get(activeChapterIndex);
        if (activeEl) {
          anchorStabilizeRef.current = {
            chapterIndex: activeChapterIndex,
            prevTop: activeEl.getBoundingClientRect().top,
          };
        }
      }
      if (pendingScrollTargetRef.current !== null || idx < activeChapterIndex) {
        setHeightsVersion((v) => v + 1);
      }
    },
    [activeChapterIndex]
  );

  const handleWindowScrollRef = useRef<() => void>(() => {});
  handleWindowScrollRef.current = () => {
    if (pendingScrollTargetRef.current !== null) return;
    const st = getDocumentScrollY();
    const delta = st - lastScrollTopRef.current;
    lastScrollTopRef.current = st;
    if (delta !== 0) {
      onScrollDelta?.(delta, st);
    }
    if (rafPendingRef.current !== null) return;
    rafPendingRef.current = requestAnimationFrame(() => {
      rafPendingRef.current = null;
      // A navigation may have started after this probe was queued; never
      // let a stale probe revert the active chapter the target is landing on.
      if (pendingScrollTargetRef.current !== null) return;
      const scroller = scrollerRef.current;
      if (!scroller) return;

      const viewportH = getDocumentViewportHeight();
      const visibleTop = Math.max(getTopChromeInset?.() ?? 0, scroller.getBoundingClientRect().top);
      const probeY = visibleTop + Math.min(80, viewportH * 0.2);

      // Check if user is inside mounted window sections
      let matchedIdx: number | null = null;
      for (let i = windowStart; i <= windowEnd; i++) {
        const el = sectionRefs.current.get(i);
        if (!el) continue;
        const r = el.getBoundingClientRect();
        if (r.top <= probeY && r.bottom >= probeY) {
          matchedIdx = i;
          break;
        }
      }

      if (matchedIdx !== null) {
        if (matchedIdx !== activeChapterIndex) {
          const el = sectionRefs.current.get(matchedIdx);
          if (el) {
            anchorStabilizeRef.current = {
              chapterIndex: matchedIdx,
              prevTop: el.getBoundingClientRect().top,
            };
          }
          setActiveChapterIndex(matchedIdx);
        }
        emitLocation(matchedIdx);
        return;
      }

      // If user dragged scrollbar outside mounted window into spacers, map scrollY -> chapterIndex.
      const scrollMid = getDocumentScrollY() + Math.min(80, viewportH * 0.2);
      let acc = 0;
      let targetIdx = activeChapterIndex;
      for (let i = 0; i < book.chapterCount; i++) {
        const h = getChapterHeight(i);
        if (scrollMid < acc + h || i === book.chapterCount - 1) {
          targetIdx = i;
          break;
        }
        acc += h;
      }

      if (targetIdx !== activeChapterIndex) {
        anchorStabilizeRef.current = null;
        setActiveChapterIndex(targetIdx);
      }
      emitLocation(targetIdx);
    });
  };

  useEffect(() => {
    const onScroll = () => handleWindowScrollRef.current();
    window.addEventListener('scroll', onScroll, { passive: true });
    return () => window.removeEventListener('scroll', onScroll);
  }, []);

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
    const step = Math.round(getDocumentViewportHeight() * 0.9);
    scrollDocumentBy(
      turnRequest.direction === 'next' ? step : -step,
      animation === 'none' ? 'auto' : 'smooth'
    );
  }, [turnRequest, animation]);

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

  const mountedIndices: number[] = [];
  for (let i = windowStart; i <= windowEnd; i++) {
    mountedIndices.push(i);
  }

  return (
    <div
      ref={scrollerRef}
      class={`chapter-scroll-viewport continuous-scroll-viewport reader-touch-selectable ${longPress.selectionActive ? 'touch-selection-active' : ''}`}
      data-testid="continuous-scroll-reader"
      style={{ '--reader-font-size': `${fontSize}px` }}
      onTouchStart={handleTouchStart}
      onTouchMove={handleTouchMove}
      onTouchEnd={handleTouchEnd}
      onTouchCancel={longPress.handleTouchEnd}
      onClick={handleClick}
    >
      <div class="chapter-scroll-inner">
        {topSpacerHeight > 0 && (
          <div
            class="continuous-spacer"
            data-testid="continuous-top-spacer"
            style={{ height: `${topSpacerHeight}px` }}
            aria-hidden="true"
          />
        )}

        {mountedIndices.map((idx) => (
          <MountedChapterSection
            key={idx}
            book={book}
            chapter={loadedChapters.get(idx)}
            chapterIndex={idx}
            onHeightMeasured={handleHeightMeasured}
            registerRef={registerRefFor(idx)}
          />
        ))}

        {bottomSpacerHeight > 0 && (
          <div
            class="continuous-spacer"
            data-testid="continuous-bottom-spacer"
            style={{ height: `${bottomSpacerHeight}px` }}
            aria-hidden="true"
          />
        )}
      </div>
    </div>
  );
}
