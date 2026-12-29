import { useCallback, useEffect, useLayoutEffect, useRef } from 'preact/hooks';
import { computeNextHeaderOffset, setDocumentScrollY } from '@/reader/scrollChrome';
import type { ReaderViewProps } from '../ReaderView';
import type { ReaderBookState, ReaderModeState, ReaderPreferences } from '../view/readerViewState';
import { useDesktopExitGutter } from './useDesktopExitGutter';

export function useReaderChrome(
  props: ReaderViewProps,
  settings: ReaderPreferences['settings'],
  { book, chapterIndex, navTarget }: ReaderBookState,
  { fixedPages, readingMode, sheet }: ReaderModeState
) {
  const { isFullscreen, onDocumentScrollChange, onMobileCollapsibleChange } = props;
  const articleFrameRef = useRef<HTMLDivElement>(null);
  const readerShellRef = useRef<HTMLDivElement>(null);
  const compactHeaderRef = useRef<HTMLDivElement>(null);
  const bottomChromeRef = useRef<HTMLDivElement>(null);

  const { isMobileViewport, desktopExitCompact } = useDesktopExitGutter(
    articleFrameRef,
    settings,
    `${book?.pathHash}:${isFullscreen}:${settings.extendedReadingArea}:${sheet}`
  );
  const isDocumentScroll = Boolean(book && !fixedPages && readingMode !== 'paginated');
  const isMobileCollapsible = Boolean(isDocumentScroll && isMobileViewport && !isFullscreen);

  useEffect(() => {
    onMobileCollapsibleChange?.(isMobileCollapsible);
  }, [isMobileCollapsible, onMobileCollapsibleChange]);

  useLayoutEffect(() => {
    onDocumentScrollChange?.(isDocumentScroll);
    if (!isDocumentScroll) {
      setDocumentScrollY(0);
    }
  }, [isDocumentScroll, onDocumentScrollChange]);

  const elements = { readerShellRef, compactHeaderRef, bottomChromeRef };
  const heights = useReaderChromeMeasurements(props, settings, elements, {
    isDocumentScroll,
    isMobileCollapsible,
    pathHash: book?.pathHash,
  });
  const offsets = useReaderChromeOffsets(props, elements, heights, {
    isDocumentScroll,
    isMobileCollapsible,
  });
  const { resetMobileChromeOffset } = offsets;

  useLayoutEffect(() => {
    if (!isMobileCollapsible) return;
    resetMobileChromeOffset();
  }, [
    isFullscreen,
    isMobileCollapsible,
    chapterIndex,
    navTarget.revision,
    resetMobileChromeOffset,
  ]);
  return {
    ...elements,
    ...offsets,
    articleFrameRef,
    isMobileViewport,
    desktopExitCompact,
    isDocumentScroll,
    isMobileCollapsible,
  };
}

type ChromeElements = {
  readerShellRef: { current: HTMLDivElement | null };
  compactHeaderRef: { current: HTMLDivElement | null };
  bottomChromeRef: { current: HTMLDivElement | null };
};

type ChromeMode = { isDocumentScroll: boolean; isMobileCollapsible: boolean };

function useReaderChromeMeasurements(
  { appShellRef, isFullscreen }: ReaderViewProps,
  settings: ReaderPreferences['settings'],
  { readerShellRef, compactHeaderRef, bottomChromeRef }: ChromeElements,
  { isDocumentScroll, isMobileCollapsible, pathHash }: ChromeMode & { pathHash: string | undefined }
) {
  const topChromeHeightRef = useRef(0);
  const bottomOffsetRef = useRef(0);
  const bottomMaxOffsetRef = useRef(0);

  useLayoutEffect(() => {
    const target = appShellRef?.current ?? readerShellRef.current;
    if (!target) return;
    if (!isDocumentScroll) {
      topChromeHeightRef.current = 0;
      bottomMaxOffsetRef.current = 0;
      bottomOffsetRef.current = 0;
      target.style.setProperty('--doc-chrome-h', '0px');
      target.style.setProperty('--doc-bottom-h', '0px');
      target.style.setProperty('--mobile-bottom-h', '0px');
      target.style.setProperty('--mobile-bottom-offset', '0px');
      target.classList.remove('mobile-chrome-hidden');
      return;
    }

    const measure = () => {
      const headerH =
        !isFullscreen || settings.showHeaderInFullscreen
          ? (compactHeaderRef.current?.offsetHeight ?? 0)
          : 0;
      const bottomH = bottomChromeRef.current?.offsetHeight ?? 0;

      topChromeHeightRef.current = headerH;
      bottomMaxOffsetRef.current = bottomH;
      if (!isMobileCollapsible) {
        bottomOffsetRef.current = 0;
      } else {
        bottomOffsetRef.current = Math.min(bottomOffsetRef.current, bottomH);
      }

      target.style.setProperty('--doc-chrome-h', `${headerH}px`);
      target.style.setProperty('--doc-bottom-h', `${bottomH}px`);
      target.style.setProperty('--mobile-bottom-h', isMobileCollapsible ? `${bottomH}px` : '0px');
      target.style.setProperty('--mobile-bottom-offset', `${bottomOffsetRef.current}px`);
      target.classList.toggle(
        'mobile-chrome-hidden',
        isMobileCollapsible && bottomOffsetRef.current >= bottomH && bottomH > 0
      );
    };

    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(measure);
    if (compactHeaderRef.current) ro.observe(compactHeaderRef.current);
    if (bottomChromeRef.current) ro.observe(bottomChromeRef.current);
    return () => ro.disconnect();
  }, [
    isDocumentScroll,
    isMobileCollapsible,
    isFullscreen,
    settings.showProgressBarInFullscreen,
    settings.showHeaderInFullscreen,
    settings.extendedReadingArea,
    pathHash,
    readerShellRef,
    compactHeaderRef,
    bottomChromeRef,
    appShellRef,
  ]);
  return { topChromeHeightRef, bottomOffsetRef, bottomMaxOffsetRef };
}

function useReaderChromeOffsets(
  { appShellRef }: ReaderViewProps,
  { readerShellRef }: ChromeElements,
  {
    topChromeHeightRef,
    bottomOffsetRef,
    bottomMaxOffsetRef,
  }: ReturnType<typeof useReaderChromeMeasurements>,
  { isDocumentScroll, isMobileCollapsible }: ChromeMode
) {
  const resetMobileChromeOffset = useCallback(() => {
    bottomOffsetRef.current = 0;
    const target = appShellRef?.current ?? readerShellRef.current;
    target?.style.setProperty('--mobile-bottom-offset', '0px');
    target?.classList.remove('mobile-chrome-hidden');
  }, [appShellRef, readerShellRef, bottomOffsetRef]);

  const handleScrollChromeDelta = useCallback(
    (deltaY: number, scrollTop: number) => {
      if (!isMobileCollapsible) return;
      const next = computeNextHeaderOffset(
        bottomOffsetRef.current,
        deltaY,
        bottomMaxOffsetRef.current,
        scrollTop
      );
      if (next !== bottomOffsetRef.current) {
        bottomOffsetRef.current = next;
        const target = appShellRef?.current ?? readerShellRef.current;
        target?.style.setProperty('--mobile-bottom-offset', `${next}px`);
        target?.classList.toggle(
          'mobile-chrome-hidden',
          next >= bottomMaxOffsetRef.current && bottomMaxOffsetRef.current > 0
        );
      }
    },
    [isMobileCollapsible, appShellRef, readerShellRef, bottomOffsetRef, bottomMaxOffsetRef]
  );

  const getTopChromeInset = useCallback(() => {
    if (!isDocumentScroll) return 0;
    return topChromeHeightRef.current;
  }, [isDocumentScroll, topChromeHeightRef]);

  const getBottomChromeInset = useCallback(() => {
    if (!isDocumentScroll) return 0;
    return Math.max(0, bottomMaxOffsetRef.current - bottomOffsetRef.current);
  }, [isDocumentScroll, bottomMaxOffsetRef, bottomOffsetRef]);
  return {
    resetMobileChromeOffset,
    handleScrollChromeDelta,
    getTopChromeInset,
    getBottomChromeInset,
  };
}
