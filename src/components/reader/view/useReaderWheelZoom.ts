import { useLayoutEffect } from 'preact/hooks';
import type { ReaderPresentationProps } from './useReaderController';

export function useReaderWheelZoom({
  actions: { preserveReadingAnchor },
  bookState: { book, errorMsg },
  chapterLifecycle: { chapter },
  chrome: { articleFrameRef, readerShellRef },
  modes: { readingMode, reflowControls },
  preferences: { changeBodySize },
}: ReaderPresentationProps['model']) {
  const enabled =
    !!book && !errorMsg && reflowControls && (readingMode === 'continuous-scroll' || !!chapter);
  useLayoutEffect(() => {
    const shell = readerShellRef.current;
    const article = articleFrameRef.current;
    if (!enabled || !shell || !article) return;

    const onWheel = (event: WheelEvent) => {
      if (event.defaultPrevented || !event.ctrlKey || !isVerticalWheel(event)) return;
      const { target } = event;
      if (target !== shell && target !== article && !isReadingSurface(target, article)) {
        return;
      }

      event.preventDefault();
      const step = event.deltaY < 0 ? 1 : -1;
      changeBodySize((size) => size + step, preserveReadingAnchor);
    };

    shell.addEventListener('wheel', onWheel, { passive: false });
    return () => shell.removeEventListener('wheel', onWheel);
  }, [articleFrameRef, readerShellRef, enabled, changeBodySize, preserveReadingAnchor]);
}

function isVerticalWheel({ deltaX, deltaY }: WheelEvent) {
  return Number.isFinite(deltaY) && deltaY !== 0 && Math.abs(deltaX) <= Math.abs(deltaY);
}

function isReadingSurface(target: EventTarget | null, article: HTMLElement) {
  return (
    target instanceof Element &&
    article.contains(target.closest('.paginated-stage, .chapter-scroll-viewport')) &&
    !target.closest('button, input, select, textarea, [contenteditable], .chapter-nav-strip')
  );
}
