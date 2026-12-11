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
import { type BookChapterMetrics, computeGlobalPercent, getChapterVirtualPage } from '@/reader/chapterMetrics';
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
  const pendingStableHeightsRef = useRef<number | null>(null);
  const pendingStableCountRef = useRef(0);
  // Independent pending-landing loop (see the tick implementation below):
  // a rAF chain driven purely by refs, not by layout-effect cleanup cycles.
  const pendingLoopRafRef = useRef<number | null>(null);
  const pendingLoopFramesRef = useRef(0);
  const topInsetRef = useRef(getTopChromeInset);
  topInsetRef.current = getTopChromeInset;
  const heightsStampRef = useRef(0);
  const pendingTickRef = useRef<((fromRaf?: boolean) => void) | null>(null);
  const pendingDeadlineRef = useRef(0);
  const pendingLastStampRef = useRef(-1);
  // Post-landing watch: after the pending target clears, the browser's
  // native scroll adjustment can still teleport the scroll (even to 0
  // after a paginated->continuous switch, where the anchor was picked
  // while the document sat at scroll 0). For a short window the tick
  // loop keeps re-asserting the landed position if the scroll deviates
  // without user intent; any wheel/touch/key scroll cancels the watch.
  const landingWatchRef = useRef<{ desired: number; stamp: number; until: number; startedAt: number } | null>(null);
  const userScrollIntentRef = useRef(0);
  const emitLocationRef = useRef<((idx: number) => void) | null>(null);
  const bookRef = useRef(book);
  bookRef.current = book;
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
    pendingStableHeightsRef.current = null;
    pendingLoopFramesRef.current = 0;
    pendingDeadlineRef.current = Date.now() + 3000;
    pendingLastStampRef.current = -1;
    landingWatchRef.current = null;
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
          // The pending target (or a chapter in its ±1 window) failed to
          // load: release the target so scroll probing is not suppressed
          // forever — the landing gate below waits for the full window.
          const pendingTarget = pendingScrollTargetRef.current;
          if (pendingTarget && Math.abs(idx - pendingTarget.chapterIndex) <= 1) {
            pendingScrollTargetRef.current = null;
            pendingStableDesiredRef.current = null;
            pendingStableHeightsRef.current = null;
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
      const virtualPage = getChapterVirtualPage(metrics, targetIdx, fraction);

      onLocationChange({
        chapterIndex: targetIdx,
        chapterTitle: chapter.title,
        chapterFraction: fraction,
        globalPercent,
        pageInChapter: virtualPage.page,
        totalPagesInChapter: virtualPage.total,
        anchor,
      });
    },
    [getTopChromeInset, loadedChapters, metrics, onLocationChange]
  );
  emitLocationRef.current = emitLocation;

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

  // Pending-target landing loop (continuous mode only). Driven purely by
  // refs and its own rAF chain, independent of layout-effect cleanup
  // cycles: effect-instance retry chains kept disappearing between reruns
  // (cleanup cancelling the pending retry while the rerun raced chapter
  // loads), leaving the target stuck after the browser's native
  // post-layout scroll adjustment teleported the scroll back toward the
  // pre-jump position. Chapter-scroll has no window/spacers and keeps its
  // own retry-until-sticks mechanism; paginated mode positions by snapped
  // screenfuls — each mode lands differently by design.
  const schedulePendingTick = useCallback(() => {
    if (pendingLoopRafRef.current === null) {
      pendingLoopRafRef.current = requestAnimationFrame(() => {
        pendingLoopRafRef.current = null;
        pendingTickRef.current?.(true);
      });
    }
  }, []);

  pendingTickRef.current = (fromRaf = false) => {
    const pending = pendingScrollTargetRef.current;
    if (!pending) {
      // Landing watch (see landingWatchRef): re-assert the landed
      // position if the browser's native adjustment teleports the scroll
      // shortly after the landing stabilized.
      const watch = landingWatchRef.current;
      if (!watch) return;
      const now = Date.now();
      if (now > watch.until || userScrollIntentRef.current >= watch.startedAt) {
        landingWatchRef.current = null;
        return;
      }
      const stamp = heightsStampRef.current;
      if (stamp !== watch.stamp) {
        watch.stamp = stamp;
        watch.until = now + 1000;
      }
      // Only correct large teleports (native resets go to the pre-jump
      // position or 0 — thousands of px away); ordinary user/programmatic
      // scrolling near the landing is left alone.
      if (Math.abs(getDocumentScrollY() - watch.desired) > 2000) {
        setDocumentScrollY(watch.desired);
        lastScrollTopRef.current = getDocumentScrollY();
      }
      schedulePendingTick();
      return;
    }
    const scroller = scrollerRef.current;
    if (!scroller) {
      schedulePendingTick();
      return;
    }
    // Budget is wall-clock based and only RAF-driven ticks count toward
    // stability/bookkeeping: synchronous kick ticks on every render must
    // not burn the budget before slow chapter loads arrive.
    if (fromRaf) pendingLoopFramesRef.current += 1;
    if (Date.now() > pendingDeadlineRef.current) {
      // Landing never stabilized (heights keep shifting): release the
      // target so free scrolling is not suppressed forever.
      pendingScrollTargetRef.current = null;
      pendingStableDesiredRef.current = null;
      pendingStableHeightsRef.current = null;
      emitLocationRef.current?.(pending.chapterIndex);
      return;
    }
    const targetIdx = pending.chapterIndex;
    const targetChapter = loadedChaptersRef.current.get(targetIdx);
    const sectionEl = sectionRefs.current.get(targetIdx);
    if (!targetChapter || !sectionEl) {
      // Waiting for the target chapter to load/mount; sections register
      // via callback refs in the commit they mount and the loop simply
      // re-checks next frame. A failed load releases the target from the
      // load effect's catch handler. The deadline extends while waiting:
      // a slow OPFS/worker chapter load on a real device must not expire
      // the landing before the chapter even arrives (that left the
      // scroll at 0 in front of the top spacer — the blank page).
      pendingDeadlineRef.current = Date.now() + 3000;
      pendingStableDesiredRef.current = null;
      pendingStableHeightsRef.current = null;
      schedulePendingTick();
      return;
    }

      // Layout still settling (heights changing): the deadline budgets
      // the stable phase, so each heights change buys a fresh window —
      // expiring mid-settle released the target at a transient desired.
      if (heightsStampRef.current !== pendingLastStampRef.current) {
        pendingLastStampRef.current = heightsStampRef.current;
        pendingDeadlineRef.current = Date.now() + 3000;
      }
      anchorStabilizeRef.current = null;
      const viewportH = getDocumentViewportHeight();
      const scrollY = getDocumentScrollY();
      const visibleTop = Math.max(topInsetRef.current?.() ?? 0, scroller.getBoundingClientRect().top);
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
      // layout effects on mode switches; an immediate scroll can be
      // clamped to the old position. Re-apply next frame (recomputing
      // from fresh rects keeps it self-correcting).
      if (Math.abs(getDocumentScrollY() - desired) > 2) {
        pendingStableDesiredRef.current = null;
        pendingStableHeightsRef.current = null;
        schedulePendingTick();
        return;
      }

      // Clear the pending target only once the landing is stable:
      // the WHOLE window around the target has loaded (checked against
      // the current navigation's state, never remembered marks), heights
      // have not changed since the previous tick, and two consecutive
      // ticks compute the same desired position. A neighbor chapter
      // loading after an early stable pair used to shift the layout (and
      // trigger the browser's native scroll adjustment back toward the
      // pre-jump position) after the target was released; the scroll
      // probe then reverted the active chapter. While pending, the loop
      // keeps re-asserting the landing across frames and layout
      // replacements until it genuinely stabilizes.
      const winStart = Math.max(0, targetIdx - 1);
      const winEnd = Math.min(Math.max(0, bookRef.current.chapterCount - 1), targetIdx + 1);
      let windowLoaded = true;
      for (let i = winStart; i <= winEnd; i++) {
        if (!loadedChaptersRef.current.has(i)) {
          windowLoaded = false;
          break;
        }
      }
      if (!windowLoaded) {
        pendingStableDesiredRef.current = null;
        pendingStableHeightsRef.current = null;
        emitLocationRef.current?.(targetIdx);
        schedulePendingTick();
        return;
      }
      const prevDesired = pendingStableDesiredRef.current;
      const prevHeights = pendingStableHeightsRef.current;
      const stamp = heightsStampRef.current;
      // A single stable pair is not enough: the browser's native
      // post-layout scroll adjustment can teleport the scroll back toward
      // the pre-jump position (even to 0 after a paginated->continuous
      // switch, where the anchor was picked at scroll 0) a few frames
      // after an early stable pair, as neighbor chapters load and images
      // hydrate; the scroll probe then reverts the active chapter. So
      // require the landing to sit perfectly still — same desired,
      // unchanged heights, scroll already there before the tick — for
      // 30 consecutive RAF frames (~0.5s): any teleport or layout shift
      // resets the count and the loop re-asserts the landing.
      if (
        prevDesired !== null &&
        prevHeights === stamp &&
        Math.abs(desired - prevDesired) <= 2 &&
        Math.abs(scrollY - desired) <= 2
      ) {
        if (fromRaf) pendingStableCountRef.current += 1;
        if (pendingStableCountRef.current >= 30) {
          pendingScrollTargetRef.current = null;
          pendingStableDesiredRef.current = null;
          pendingStableHeightsRef.current = null;
          pendingStableCountRef.current = 0;
          landingWatchRef.current = {
            desired,
            stamp: heightsStampRef.current,
            until: Date.now() + 10000,
            startedAt: Date.now(),
          };
          emitLocationRef.current?.(targetIdx);
          schedulePendingTick();
          return;
        }
      } else {
        pendingStableCountRef.current = 0;
        pendingStableDesiredRef.current = desired;
        pendingStableHeightsRef.current = stamp;
      }
      emitLocationRef.current?.(targetIdx);
      schedulePendingTick();
    };

    // Kick the loop synchronously in layout (same commit as the chapter
    // registration) whenever positioning inputs change; the loop's own
    // rAF chain carries it across frames and layout replacements.
    useLayoutEffect(() => {
      pendingTickRef.current?.();
    }, [activeChapterIndex, loadedChapters, windowStart, initialTarget, emitLocation, getTopChromeInset, heightsVersion]);

    // Stop the loop on unmount (mode switch away / book close).
    useEffect(() => {
      return () => {
        if (pendingLoopRafRef.current !== null) {
          cancelAnimationFrame(pendingLoopRafRef.current);
          pendingLoopRafRef.current = null;
        }
      };
    }, []);

    // User scroll intent cancels the landing loop and the post-landing
    // watch (the user is deliberately scrolling/turning away from the
    // landed position; the loop must not fight them back to it). Intent
    // means an actual scroll gesture — wheel, touch/pointer drag beyond
    // a tap threshold, or scroll keys. A bare pointerdown/click (e.g.
    // tapping outside the drawer to close it right after a mode switch)
    // must NOT cancel: that aborted landings mid-flight and left the
    // scroll at 0 in front of the top spacer.
    useEffect(() => {
      const mark = () => {
        userScrollIntentRef.current = Date.now();
        pendingScrollTargetRef.current = null;
        pendingStableDesiredRef.current = null;
        pendingStableHeightsRef.current = null;
        pendingStableCountRef.current = 0;
        landingWatchRef.current = null;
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
        if (downPos && Math.hypot(e.clientX - downPos.x, e.clientY - downPos.y) > 10) {
          mark();
        }
      };
      const onPointerEnd = (e: PointerEvent) => {
        // A tap/click INSIDE the reading viewport (tap-zone page turn,
        // footnote open) is user intent to leave the landed spot; a
        // click outside it (e.g. closing the drawer right after a mode
        // switch) is not and must not cancel the watch.
        if (downPos && (e.target as Element | null)?.closest?.('[data-testid="continuous-scroll-reader"]')) {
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
      heightsStampRef.current += 1;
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

      // Transient scroll-to-top (fullscreen/resize layout flips can
      // momentarily report scrollY 0 while the window is mid-book):
      // mapping that through the spacer heights would jump the window
      // to chapter 0 and emit it as the reading position. Keep the
      // current chapter; a genuine drag to the top still resolves via
      // the fallback as soon as scrollY is nonzero again.
      if (getDocumentScrollY() <= 0 && activeChapterIndex !== 0) {
        emitLocation(activeChapterIndex);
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
