import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { useI18n } from '@/i18n';
import { buildAnchorFromBlock, captureVerticalAnchor } from '@/reader/anchor';
import {
  hydrateChapterImages,
  loadBookChapter,
  prefetchAdjacentChapters,
} from '@/reader/chapterLoader';
import {
  type BookChapterMetrics,
  computeGlobalPercent,
  getChapterVirtualPage,
} from '@/reader/chapterMetrics';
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
import { retainedScrollAnchor, useScrollIntent } from './useScrollIntent';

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
  onHeightMeasured: (chapterIndex: number, height: number, resized?: boolean) => void;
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
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- Re-register when the placeholder becomes a measured chapter.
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
        onHeightMeasured(chapter.chapterIndex, measureOccupied(sectionRef.current), true);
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
        onHeightMeasured(chapter.chapterIndex, measureOccupied(sectionRef.current), true);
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
        <p class="muted">
          {t(book.format === 'txt' ? 'reader.loadingText' : 'reader.loadingChapter')}
        </p>
      </section>
    );
  }

  return (
    <section
      ref={setSectionRef}
      class={
        book.format === 'txt' ? 'continuous-chapter continuous-text-section' : 'continuous-chapter'
      }
      data-continuous-chapter={chapter.chapterIndex}
    >
      <div
        class="reader-prose"
        data-testid={
          chapter.chapterIndex !== undefined
            ? `continuous-prose-${chapter.chapterIndex}`
            : undefined
        }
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
  const scrollTargetRef = useRef<PaginatedTarget | null>(null);
  const alignmentFrameRef = useRef<number | null>(null);
  const alignTargetRef = useRef<() => void>(() => {});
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
    scrollTargetRef.current = initialTarget;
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

  const cancelTarget = useCallback(() => {
    scrollTargetRef.current = null;
    pendingScrollTargetRef.current = null;
  }, []);
  useScrollIntent(scrollerRef, cancelTarget);

  // Coalesce geometry changes, including the parent switching to document scroll.
  const scheduleAlignment = useCallback(() => {
    if (!scrollTargetRef.current || alignmentFrameRef.current !== null) return;
    alignmentFrameRef.current = requestAnimationFrame(() => {
      alignmentFrameRef.current = null;
      alignTargetRef.current();
    });
  }, []);

  // Load window chapters [windowStart .. windowEnd] and evict distant chapters from React state.
  useEffect(() => {
    const loading = loadingSetRef.current;
    let active = true;
    for (let idx = windowStart; idx <= windowEnd; idx++) {
      if (loadedChaptersRef.current.has(idx) || loading.has(idx)) {
        continue;
      }
      loading.add(idx);
      void loadBookChapter(book, idx)
        .then((rec) => {
          if (!active) return;
          loading.delete(idx);
          if (!rec) {
            if (pendingScrollTargetRef.current?.chapterIndex === idx) cancelTarget();
            return;
          }
          if (!scrollTargetRef.current && idx < effectiveActiveChapter) {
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
          if (!active) return;
          loading.delete(idx);
          if (pendingScrollTargetRef.current?.chapterIndex === idx) cancelTarget();
        });
    }

    prefetchAdjacentChapters(book, effectiveActiveChapter);

    return () => {
      active = false;
      // Clear pending loading flags for unmounted/cancelled requests so retries succeed cleanly.
      loading.clear();
    };
  }, [book, effectiveActiveChapter, windowStart, windowEnd, cancelTarget]);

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
      const retained = retainedScrollAnchor(
        scrollTargetRef.current,
        lastScrollTopRef.current,
        book.format === 'txt'
      );
      const anchor: ReadingAnchor =
        retained ??
        (sectionEl
          ? captureVerticalAnchor(sectionEl, visibleTop, chapter, globalPercent)
          : buildAnchorFromBlock(chapter, document.createElement('div'), 0, globalPercent));
      const virtualPage = getChapterVirtualPage(metrics, targetIdx, fraction);

      onLocationChange({
        chapterIndex: targetIdx,
        chapterTitle: chapter.title,
        chapterFraction: fraction,
        globalPercent: anchor.globalPercent,
        pageInChapter: virtualPage.page,
        totalPagesInChapter: virtualPage.total,
        anchor,
      });
    },
    [book.format, getTopChromeInset, loadedChapters, metrics, onLocationChange]
  );

  const captureCurrentAnchor = useCallback((): ReadingAnchor | null => {
    const pending = pendingScrollTargetRef.current;
    if (pending?.anchor) return pending.anchor;
    const retained = retainedScrollAnchor(
      scrollTargetRef.current,
      lastScrollTopRef.current,
      book.format === 'txt'
    );
    if (retained) return retained;
    const scroller = scrollerRef.current;
    if (!scroller) return null;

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
  }, [activeChapterIndex, book.format, getTopChromeInset, metrics, windowStart, windowEnd]);

  useLayoutEffect(() => {
    if (!anchorCaptureRef) return;
    anchorCaptureRef.current = captureCurrentAnchor;
    return () => {
      if (anchorCaptureRef.current === captureCurrentAnchor) {
        anchorCaptureRef.current = null;
      }
    };
  }, [anchorCaptureRef, captureCurrentAnchor]);

  alignTargetRef.current = () => {
    const target = scrollTargetRef.current;
    const scroller = scrollerRef.current;
    if (!target || !scroller) return;
    const idx = target.chapterIndex;
    const section = sectionRefs.current.get(idx);
    if (!section || !loadedChaptersRef.current.has(idx)) return;

    const current = getDocumentScrollY();
    const viewportH = getDocumentViewportHeight();
    const visibleTop = Math.max(getTopChromeInset?.() ?? 0, scroller.getBoundingClientRect().top);
    const sectionRect = section.getBoundingClientRect();
    let desired = current + sectionRect.top - visibleTop;
    if (target.kind === 'end') {
      desired = current + sectionRect.bottom - viewportH;
    } else if (target.kind === 'fraction') {
      const fraction = Math.max(0, Math.min(1, target.fraction ?? 0));
      desired += fraction * Math.max(0, sectionRect.height - viewportH * 0.5);
    } else if (target.kind === 'anchor' || target.kind === 'fragment') {
      const rect = measureReaderTarget(section, target);
      if (rect) desired = current + rect.top - visibleTop;
    }

    desired = Math.max(0, desired);
    if (Math.abs(desired - current) > 1) setDocumentScrollY(desired);
    lastScrollTopRef.current = getDocumentScrollY();
    pendingScrollTargetRef.current = null;
    anchorStabilizeRef.current = null;
    emitLocation(idx);
  };

  // A slow target wakes this effect when it mounts. Image loads and spacer
  // height changes can refine the landing until the reader scrolls again.
  useLayoutEffect(() => {
    scheduleAlignment();
  }, [initialTarget, loadedChapters, heightsVersion, windowStart, fontSize, scheduleAlignment]);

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

  // Keep the user's current active section pinned visually when chapters/heights change above it.
  useLayoutEffect(() => {
    if (scrollTargetRef.current) return;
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
    (idx: number, height: number, resized = false) => {
      const prev = measuredHeightsRef.current.get(idx);
      if (prev === height || height <= 0) return;
      measuredHeightsRef.current.set(idx, height);
      if (scrollTargetRef.current) {
        scheduleAlignment();
      } else if (
        resized &&
        idx < activeChapterIndex &&
        prev !== undefined &&
        !anchorStabilizeRef.current
      ) {
        // The resized section is already in the document. The old viewport
        // position moved by this height delta before the observer ran.
        setDocumentScrollY(getDocumentScrollY() + height - prev);
        lastScrollTopRef.current = getDocumentScrollY();
      }
      if (idx < activeChapterIndex) setHeightsVersion((v) => v + 1);
    },
    [activeChapterIndex, scheduleAlignment]
  );

  const handleWindowScrollRef = useRef<() => void>(() => {});
  handleWindowScrollRef.current = () => {
    if (pendingScrollTargetRef.current !== null) return;
    const st = getDocumentScrollY();
    const delta = st - lastScrollTopRef.current;
    if (scrollTargetRef.current) {
      if (delta === 0 || alignmentFrameRef.current !== null) return;
      cancelTarget();
    }
    lastScrollTopRef.current = st;
    if (delta !== 0) {
      onScrollDelta?.(delta, st);
    }
    if (rafPendingRef.current !== null) return;
    const revision = appliedRevisionRef.current;
    rafPendingRef.current = requestAnimationFrame(() => {
      rafPendingRef.current = null;
      // A navigation may have started after this probe was queued; never
      // let a stale probe revert the active chapter the target is landing on.
      if (pendingScrollTargetRef.current !== null || appliedRevisionRef.current !== revision)
        return;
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
    cancelTarget();
    if (!scrollerRef.current) return;
    const step = Math.round(getDocumentViewportHeight() * 0.9);
    scrollDocumentBy(
      turnRequest.direction === 'next' ? step : -step,
      animation === 'none' ? 'auto' : 'smooth'
    );
  }, [turnRequest, animation, cancelTarget]);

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
