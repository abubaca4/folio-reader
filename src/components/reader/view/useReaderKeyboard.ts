import { useEffect } from 'preact/hooks';
import { isReaderKeyTarget } from '@/reader/session/readerFormat';
import { isFixedPageFormat, type BookMetadata } from '@/types/book';
import type { ReadingMode } from '@/types/reader';

type RequestPageTurn = (direction: 'prev' | 'next', lines?: number) => void;

type ReaderKeyboardOptions = {
  book: BookMetadata | null;
  activeFootnote: object | null;
  showNavigation: boolean;
  hasToc: boolean;
  showSearch: boolean;
  showJump: boolean;
  showInfo: boolean;
  showDrawer: boolean;
  isFullscreen: boolean;
  onFullscreenChange: (fullscreen: boolean) => void;
  requestPageTurn: RequestPageTurn;
  handleManualSync: () => void;
  readingMode: ReadingMode;
  reflowControls: boolean;
  setShowSearch: (show: boolean) => void;
  setShowDrawer: (show: boolean) => void;
  setShowNavigation: (show: boolean) => void;
};

export function useReaderKeyboard({
  book,
  activeFootnote,
  showNavigation,
  hasToc,
  showSearch,
  showJump,
  showInfo,
  showDrawer,
  isFullscreen,
  onFullscreenChange,
  requestPageTurn,
  handleManualSync,
  readingMode,
  reflowControls,
  setShowSearch,
  setShowDrawer,
  setShowNavigation,
}: ReaderKeyboardOptions) {
  // Desktop keyboard controls (Section 6.6)
  useEffect(() => {
    if (!book) return;
    const anyModalOpen = Boolean(
      activeFootnote || showNavigation || showSearch || showJump || showInfo || showDrawer
    );

    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;

      if (
        handleReaderOverlayKey(e, {
          fixedPages: isFixedPageFormat(book.format),
          anyModalOpen,
          showDrawer,
          isFullscreen,
          setShowSearch,
          setShowDrawer,
          onFullscreenChange,
        })
      )
        return;

      if (anyModalOpen || isReaderKeyTarget(e)) return;
      if (
        !reflowControls &&
        (e.ctrlKey || e.metaKey || (e.key === ' ' && target?.tagName === 'BUTTON'))
      )
        return;

      if (handleReaderPageKey(e, requestPageTurn, reflowControls && readingMode === 'paginated'))
        return;
      handleReaderActionKey(e, {
        hasToc,
        setShowNavigation,
        isFullscreen,
        onFullscreenChange,
        handleManualSync,
      });
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    book,
    activeFootnote,
    showNavigation,
    hasToc,
    showSearch,
    showJump,
    showInfo,
    showDrawer,
    isFullscreen,
    onFullscreenChange,
    requestPageTurn,
    handleManualSync,
    readingMode,
    reflowControls,
    setShowSearch,
    setShowDrawer,
    setShowNavigation,
  ]);
}

function handleReaderPageKey(
  e: KeyboardEvent,
  requestPageTurn: RequestPageTurn,
  canStepLine: boolean
) {
  switch (e.key) {
    case 'ArrowRight':
    case 'PageDown':
    case ' ':
      e.preventDefault();
      requestPageTurn('next');
      return true;
    case 'ArrowLeft':
    case 'PageUp':
      e.preventDefault();
      requestPageTurn('prev');
      return true;
    case 'ArrowDown':
    case 'ArrowUp':
      // One-line step in paginated mode; native scrolling in scroll modes.
      if (!canStepLine) return false;
      e.preventDefault();
      requestPageTurn(e.key === 'ArrowDown' ? 'next' : 'prev', 1);
      return true;
    default:
      return false;
  }
}

function handleReaderOverlayKey(
  e: KeyboardEvent,
  {
    fixedPages,
    anyModalOpen,
    showDrawer,
    isFullscreen,
    onFullscreenChange,
    setShowSearch,
    setShowDrawer,
  }: Pick<
    ReaderKeyboardOptions,
    'showDrawer' | 'isFullscreen' | 'onFullscreenChange' | 'setShowSearch' | 'setShowDrawer'
  > & {
    fixedPages: boolean;
    anyModalOpen: boolean;
  }
) {
  if (!fixedPages && (e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f') {
    e.preventDefault();
    setShowSearch(true);
    return true;
  }

  if (e.key === 'Escape') {
    if (showDrawer) {
      setShowDrawer(false);
      return true;
    }
    if (!anyModalOpen && isFullscreen) {
      onFullscreenChange(false);
      return true;
    }
  }
  return false;
}

function handleReaderActionKey(
  e: KeyboardEvent,
  {
    hasToc,
    setShowNavigation,
    isFullscreen,
    onFullscreenChange,
    handleManualSync,
  }: Pick<
    ReaderKeyboardOptions,
    'hasToc' | 'setShowNavigation' | 'isFullscreen' | 'onFullscreenChange' | 'handleManualSync'
  >
) {
  if (hasToc && e.key.toLowerCase() === 't') {
    e.preventDefault();
    setShowNavigation(true);
  } else if (e.key.toLowerCase() === 'f') {
    e.preventDefault();
    onFullscreenChange(!isFullscreen);
  } else if (e.key.toLowerCase() === 's') {
    e.preventDefault();
    handleManualSync();
  }
}
