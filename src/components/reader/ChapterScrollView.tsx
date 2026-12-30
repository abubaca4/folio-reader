import { useCallback, useEffect, useLayoutEffect, useRef } from 'preact/hooks';
import { useI18n } from '@/i18n';
import { buildAnchorFromBlock, captureVerticalAnchor } from '@/reader/anchor';
import { hydrateChapterImages } from '@/reader/chapterLoader';
import {
  type BookChapterMetrics,
  computeGlobalPercent,
  getChapterVirtualPage,
} from '@/reader/chapterMetrics';
import { createExternalImageLoader } from '@/reader/externalImages/chapterImages';
import {
  getDocumentMaxScroll,
  getDocumentScrollY,
  getDocumentViewportHeight,
  scrollDocumentBy,
  setDocumentScrollY,
} from '@/reader/scrollChrome';
import type { BookMetadata, ChapterRecord, ReadingAnchor } from '@/types/book';
import type { PageTurnAnimation } from '@/types/reader';
import { measureReaderTarget, type PaginatedTarget } from './PaginatedView';
import { useScrollInteractions } from './scroll/useScrollInteractions';
import {
  retainedScrollAnchor,
  type ScrollViewProps,
  useScrollAlignment,
  useScrollFrameCleanup,
  useScrollIntent,
  useWindowScrollListener,
} from './scroll/useScrollIntent';

export interface ChapterScrollViewProps extends ScrollViewProps {
  book: BookMetadata;
  chapter: ChapterRecord;
  metrics: BookChapterMetrics;
  fontSize: number;
  animation?: PageTurnAnimation;
  enableTapZones?: boolean;
  initialTarget: PaginatedTarget;
  turnRequest: { direction: 'prev' | 'next'; seq: number } | null;
  onRequestChapter: (targetChapterIndex: number, targetEnd: boolean) => void;
}

export function ChapterScrollView(props: ChapterScrollViewProps) {
  const { book, chapter, fontSize, enableTapZones = true, onRequestChapter } = props;
  const { t } = useI18n();
  const scrollerRef = useRef<HTMLDivElement>(null);
  const proseRef = useRef<HTMLDivElement>(null);
  const { selectionActive, ...interactions } = useScrollInteractions(scrollerRef, proseRef, {
    ...props,
    enableTapZones,
  });
  const position = useChapterScrollPosition(props, scrollerRef, proseRef);
  const alignmentFrameRef = useChapterAlignment(props, scrollerRef, proseRef, position);
  const rafPendingRef = useRef<number | null>(null);
  useScrollFrameCleanup(rafPendingRef);
  useChapterScrollTurns(props, scrollerRef, position.cancelTarget);
  useChapterScrollEvents(props.onScrollDelta, position, alignmentFrameRef, rafPendingRef);

  return (
    <div
      ref={scrollerRef}
      class="chapter-scroll-viewport"
      data-testid="chapter-scroll-reader"
      style={{ '--reader-font-size': `${fontSize}px` }}
      {...interactions}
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
          class={`reader-prose reader-touch-selectable ${selectionActive ? 'touch-selection-active' : ''}`}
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

type ChapterElementRef = { current: HTMLDivElement | null };

function useChapterScrollPosition(
  {
    book,
    chapter,
    metrics,
    anchorCaptureRef,
    onLocationChange,
    getTopChromeInset,
  }: ChapterScrollViewProps,
  scrollerRef: ChapterElementRef,
  proseRef: ChapterElementRef
) {
  const scrollTargetRef = useRef<PaginatedTarget | null>(null);
  const lastScrollTopRef = useRef(0);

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
  }, [book.format, chapter, getTopChromeInset, metrics, scrollerRef, proseRef]);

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
  }, [captureCurrentAnchor, chapter, metrics, onLocationChange, scrollerRef]);

  const emitLocationRef = useRef(emitCurrentLocation);
  emitLocationRef.current = emitCurrentLocation;
  return { scrollTargetRef, lastScrollTopRef, cancelTarget, emitCurrentLocation, emitLocationRef };
}

type ChapterScrollPosition = ReturnType<typeof useChapterScrollPosition>;

function useChapterAlignment(
  { book, chapter, initialTarget, fontSize, getTopChromeInset }: ChapterScrollViewProps,
  scrollerRef: ChapterElementRef,
  proseRef: ChapterElementRef,
  { scrollTargetRef, lastScrollTopRef, emitLocationRef }: ChapterScrollPosition
) {
  const appliedRevisionRef = useRef(-1);
  const alignmentFrameRef = useRef<number | null>(null);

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
  }, [
    getTopChromeInset,
    scrollerRef,
    proseRef,
    scrollTargetRef,
    lastScrollTopRef,
    emitLocationRef,
  ]);
  const alignTargetRef = useRef(alignTarget);
  alignTargetRef.current = alignTarget;

  // Wait for parent layout and coalesce resize and image notifications into one frame.
  const scheduleAlignment = useCallback(() => {
    if (!scrollTargetRef.current || alignmentFrameRef.current !== null) return;
    alignmentFrameRef.current = requestAnimationFrame(() => {
      alignmentFrameRef.current = null;
      alignTargetRef.current();
    });
  }, [scrollTargetRef]);

  useLayoutEffect(() => {
    if (
      initialTarget.chapterIndex !== chapter.chapterIndex ||
      appliedRevisionRef.current === initialTarget.revision
    )
      return;
    appliedRevisionRef.current = initialTarget.revision;
    scrollTargetRef.current = initialTarget;
    scheduleAlignment();
  }, [chapter.chapterIndex, initialTarget, scheduleAlignment, scrollTargetRef]);

  useLayoutEffect(() => {
    scheduleAlignment();
  }, [fontSize, scheduleAlignment]);

  useScrollAlignment(scrollerRef, alignmentFrameRef, scheduleAlignment);

  useEffect(() => {
    const prose = proseRef.current;
    const scroller = scrollerRef.current;
    if (!prose || !scroller) return;
    const imageSettled = () => {
      if (scrollTargetRef.current) scheduleAlignment();
      else emitLocationRef.current();
    };
    const disposeAssets = hydrateChapterImages(prose, book.pathHash, imageSettled);
    const disposeExternal = createExternalImageLoader()?.(prose, (marker, reveal) => {
      const top = Math.max(getTopChromeInset?.() ?? 0, scroller.getBoundingClientRect().top);
      if (!scrollTargetRef.current && marker.getBoundingClientRect().bottom <= top) {
        const height = prose.offsetHeight;
        const scroll = getDocumentScrollY();
        reveal();
        if (prose.offsetHeight !== height) setDocumentScrollY(scroll + prose.offsetHeight - height);
        lastScrollTopRef.current = getDocumentScrollY();
      } else {
        reveal();
      }
      imageSettled();
    });
    return () => {
      disposeExternal?.();
      disposeAssets();
    };
  }, [
    book.pathHash,
    chapter,
    scheduleAlignment,
    getTopChromeInset,
    proseRef,
    scrollerRef,
    scrollTargetRef,
    lastScrollTopRef,
    emitLocationRef,
  ]);
  return alignmentFrameRef;
}

function useChapterScrollTurns(
  { book, chapter, turnRequest, animation = 'slide', onRequestChapter }: ChapterScrollViewProps,
  scrollerRef: ChapterElementRef,
  cancelTarget: () => void
) {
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
    scrollerRef,
  ]);
}

function useChapterScrollEvents(
  onScrollDelta: ChapterScrollViewProps['onScrollDelta'],
  { scrollTargetRef, lastScrollTopRef, cancelTarget, emitCurrentLocation }: ChapterScrollPosition,
  alignmentFrameRef: { current: number | null },
  rafPendingRef: { current: number | null }
) {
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

  useWindowScrollListener(handleWindowScrollRef);
}
