import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { estimateChapterHeight, sumChapterHeights } from './continuous/estimateChapterHeight';
import { MountedChapterSection } from './continuous/MountedChapterSection';
import {
  useContinuousAnchorCapture,
  useContinuousLocation,
} from './continuous/useContinuousLocation';
import { useContinuousScrollEvents } from './continuous/useContinuousScrollEvents';
import { loadBookChapter, prefetchAdjacentChapters } from '@/reader/chapterLoader';
import type { BookChapterMetrics } from '@/reader/chapterMetrics';
import {
  getDocumentScrollY,
  getDocumentViewportHeight,
  scrollDocumentBy,
  setDocumentScrollY,
} from '@/reader/scrollChrome';
import { createMarkdownImageLoader } from '@/reader/markdown/chapterImages';
import { loadDeviceSettings } from '@/storage/settingsStore';
import type { BookFormat, BookMetadata, ChapterRecord } from '@/types/book';
import type { PageTurnAnimation } from '@/types/reader';
import { measureReaderTarget, type PaginatedTarget } from './PaginatedView';
import { useScrollInteractions } from './scroll/useScrollInteractions';
import {
  type ScrollViewProps,
  useScrollAlignment,
  useScrollIntent,
} from './scroll/useScrollIntent';

export interface ContinuousScrollViewProps extends ScrollViewProps {
  book: BookMetadata;
  onChapterUnavailable?: (book: BookMetadata, index: number) => void;
  initialChapterIndex: number;
  metrics: BookChapterMetrics;
  fontSize: number;
  animation?: PageTurnAnimation;
  enableTapZones?: boolean;
  initialTarget: PaginatedTarget;
  turnRequest: { direction: 'prev' | 'next'; seq: number } | null;
}

function useMarkdownImages(format: BookFormat) {
  const [load] = useState(() =>
    format === 'md' && loadDeviceSettings().loadMarkdownImages
      ? createMarkdownImageLoader()
      : undefined
  );
  return load;
}

export function ContinuousScrollView(props: ContinuousScrollViewProps) {
  const { book, fontSize, metrics, enableTapZones = true, getTopChromeInset } = props;
  const scrollerRef = useRef<HTMLDivElement>(null);
  const loadMarkdownImages = useMarkdownImages(book.format);
  const { selectionActive, ...interactions } = useScrollInteractions(scrollerRef, scrollerRef, {
    ...props,
    enableTapZones,
  });
  const position = useContinuousPosition(props);
  const { effectiveActiveChapter } = position;
  const windowStart = Math.max(0, effectiveActiveChapter - 1);
  const windowEnd = Math.min(Math.max(0, book.chapterCount - 1), effectiveActiveChapter + 1);
  const bounds = { windowStart, windowEnd };
  const chapters = useContinuousChapters(book.pathHash, metrics);
  const { loadedChapters, registerRefFor, getChapterHeight } = chapters;
  const topSpacerHeight = sumChapterHeights(0, windowStart, getChapterHeight);
  const bottomSpacerHeight = sumChapterHeights(windowEnd + 1, book.chapterCount, getChapterHeight);
  useScrollIntent(scrollerRef, position.cancelTarget);
  useContinuousChapterLoad(props, bounds, position, chapters);
  const emitLocation = useContinuousLocation(props, scrollerRef, position, chapters);
  useContinuousAnchorCapture(props, bounds, scrollerRef, position, chapters);
  const { alignmentFrameRef, scheduleAlignment } = useContinuousAlignment(
    props,
    windowStart,
    scrollerRef,
    position,
    chapters,
    emitLocation
  );
  const handleHeightMeasured = useContinuousHeights(
    scrollerRef,
    position,
    chapters,
    scheduleAlignment
  );
  useContinuousScrollEvents({
    props,
    bounds,
    scrollerRef,
    position,
    chapters,
    alignmentFrameRef,
    emitLocation,
  });
  useContinuousTurns(props, scrollerRef, position.cancelTarget);

  const mountedIndices: number[] = [];
  for (let i = windowStart; i <= windowEnd; i++) {
    mountedIndices.push(i);
  }

  return (
    <div
      ref={scrollerRef}
      class={`chapter-scroll-viewport continuous-scroll-viewport reader-touch-selectable ${selectionActive ? 'touch-selection-active' : ''}`}
      data-testid="continuous-scroll-reader"
      style={{ '--reader-font-size': `${fontSize}px` }}
      {...interactions}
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
            onHeightMeasured={handleHeightMeasured}
            loadMarkdownImages={loadMarkdownImages}
            getTopChromeInset={getTopChromeInset}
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

export type ContinuousElementRef = { current: HTMLDivElement | null };
export type ChapterWindowBounds = { windowStart: number; windowEnd: number };

function useContinuousPosition({ initialChapterIndex, initialTarget }: ContinuousScrollViewProps) {
  const [activeChapterIndex, setActiveChapterIndex] = useState(initialChapterIndex);
  const scrollTargetRef = useRef<PaginatedTarget | null>(null);
  const appliedRevisionRef = useRef(-1);
  const pendingScrollTargetRef = useRef<PaginatedTarget | null>(null);
  const anchorStabilizeRef = useRef<{ chapterIndex: number; prevTop: number } | null>(null);
  const lastScrollTopRef = useRef(0);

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

  const cancelTarget = useCallback(() => {
    scrollTargetRef.current = null;
    pendingScrollTargetRef.current = null;
  }, []);
  return {
    activeChapterIndex,
    setActiveChapterIndex,
    effectiveActiveChapter,
    scrollTargetRef,
    appliedRevisionRef,
    pendingScrollTargetRef,
    anchorStabilizeRef,
    lastScrollTopRef,
    cancelTarget,
  };
}

export type ContinuousPosition = ReturnType<typeof useContinuousPosition>;

function useContinuousChapters(pathHash: string, metrics: BookChapterMetrics) {
  const [loadedChapters, setLoadedChapters] = useState<Map<number, ChapterRecord>>(() => new Map());
  const [heightsVersion, setHeightsVersion] = useState(0);
  const measuredHeightsRef = useRef<Map<number, number>>(new Map());
  const sectionRefs = useRef<Map<number, HTMLElement>>(new Map());
  const loadedChaptersRef = useRef<Map<number, ChapterRecord>>(new Map());
  const loadingSetRef = useRef<Set<number>>(new Set());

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

  const getChapterHeight = useCallback(
    (idx: number) => measuredHeightsRef.current.get(idx) ?? estimateChapterHeight(metrics, idx),
    [metrics]
  );

  // Reset per-book measurement caches when book changes.
  useEffect(() => {
    measuredHeightsRef.current.clear();
    sectionRefs.current.clear();
    loadingSetRef.current.clear();
    loadedChaptersRef.current = new Map();
    setLoadedChapters(new Map());
  }, [pathHash]);
  return {
    loadedChapters,
    loadedChaptersRef,
    setLoadedChapters,
    heightsVersion,
    setHeightsVersion,
    measuredHeightsRef,
    sectionRefs,
    loadingSetRef,
    registerRefFor,
    getChapterHeight,
  };
}

export type ContinuousChapters = ReturnType<typeof useContinuousChapters>;

function useContinuousChapterLoad(
  { book, onChapterUnavailable }: ContinuousScrollViewProps,
  { windowStart, windowEnd }: ChapterWindowBounds,
  {
    effectiveActiveChapter,
    cancelTarget,
    pendingScrollTargetRef,
    scrollTargetRef,
    anchorStabilizeRef,
  }: ContinuousPosition,
  { loadingSetRef, loadedChaptersRef, sectionRefs, setLoadedChapters }: ContinuousChapters
) {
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
            onChapterUnavailable?.(book, idx);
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
  }, [
    book,
    effectiveActiveChapter,
    windowStart,
    windowEnd,
    cancelTarget,
    onChapterUnavailable,
    pendingScrollTargetRef,
    scrollTargetRef,
    anchorStabilizeRef,
    loadingSetRef,
    loadedChaptersRef,
    sectionRefs,
    setLoadedChapters,
  ]);
}

function useContinuousAlignment(
  { initialTarget, fontSize, getTopChromeInset }: ContinuousScrollViewProps,
  windowStart: number,
  scrollerRef: ContinuousElementRef,
  {
    scrollTargetRef,
    pendingScrollTargetRef,
    lastScrollTopRef,
    anchorStabilizeRef,
  }: ContinuousPosition,
  { sectionRefs, loadedChaptersRef, loadedChapters, heightsVersion }: ContinuousChapters,
  emitLocation: (chapterIndex: number) => void
) {
  const alignmentFrameRef = useRef<number | null>(null);
  const alignTargetRef = useRef<() => void>(() => {});

  // Coalesce geometry changes, including the parent switching to document scroll.
  const scheduleAlignment = useCallback(() => {
    if (!scrollTargetRef.current || alignmentFrameRef.current !== null) return;
    alignmentFrameRef.current = requestAnimationFrame(() => {
      alignmentFrameRef.current = null;
      alignTargetRef.current();
    });
  }, [scrollTargetRef]);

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

  useScrollAlignment(scrollerRef, alignmentFrameRef, scheduleAlignment);
  return { alignmentFrameRef, scheduleAlignment };
}

function useContinuousHeights(
  scrollerRef: ContinuousElementRef,
  { scrollTargetRef, activeChapterIndex, anchorStabilizeRef, lastScrollTopRef }: ContinuousPosition,
  { sectionRefs, measuredHeightsRef, setHeightsVersion }: ContinuousChapters,
  scheduleAlignment: () => void
) {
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
    (idx: number, height: number, resized = false, resizedAboveViewport = false) => {
      const prev = measuredHeightsRef.current.get(idx);
      if (prev === height || height <= 0) return;
      measuredHeightsRef.current.set(idx, height);
      if (scrollTargetRef.current) {
        scheduleAlignment();
      } else if (
        resized &&
        (idx < activeChapterIndex || (idx === activeChapterIndex && resizedAboveViewport)) &&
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
    [
      activeChapterIndex,
      scheduleAlignment,
      scrollTargetRef,
      anchorStabilizeRef,
      lastScrollTopRef,
      measuredHeightsRef,
      setHeightsVersion,
    ]
  );
  return handleHeightMeasured;
}

function useContinuousTurns(
  { turnRequest, animation = 'slide' }: ContinuousScrollViewProps,
  scrollerRef: ContinuousElementRef,
  cancelTarget: () => void
) {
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
  }, [turnRequest, animation, cancelTarget, scrollerRef]);
}
