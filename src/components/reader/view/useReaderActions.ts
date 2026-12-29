import { useCallback } from 'preact/hooks';
import { resolveChapterIndexForAnchor } from '@/reader/anchor';
import type { DocumentLayout } from '@/reader/session/documentLayout';
import { CacheManager, getFootnote } from '@/storage';
import type { ReadingMode, TapZoneKey } from '@/types/reader';
import type {
  ReaderBookState,
  ReaderOverlayState,
  ReaderModeState,
  ReaderPreferences,
  ReaderProgressState,
} from './readerViewState';
import type { ReaderViewProps } from '../ReaderView';
import type { ReaderNavigation } from './useReaderNavigation';

export function useReaderFootnotes(
  { book }: ReaderBookState,
  { setActiveFootnote }: ReaderOverlayState
) {
  const handleOpenFootnote = useCallback(
    async (rawId: string) => {
      if (!book) return;
      const hashFrag = rawId.includes('#') ? (rawId.split('#')[1] ?? rawId) : rawId;
      const record =
        (await getFootnote(book.pathHash, rawId)) ??
        (await getFootnote(book.pathHash, hashFrag)) ??
        null;
      setActiveFootnote({ id: rawId, record });
    },
    [book, setActiveFootnote]
  );
  return handleOpenFootnote;
}

export function useReaderModeActions(
  { book, setTurnRequest, documentLayout, setDocumentLayout }: ReaderBookState,
  { locationRef, anchorCaptureRef }: ReaderProgressState,
  { settings, updateSettings }: ReaderPreferences,
  { navigateToTarget }: ReaderNavigation,
  { setShowInfo }: ReaderOverlayState
) {
  const preserveReadingAnchor = useCallback(() => {
    const anchor = anchorCaptureRef.current?.() ?? locationRef.current?.anchor;
    setTurnRequest(null);
    if (book && anchor) {
      navigateToTarget(
        resolveChapterIndexForAnchor(book, anchor),
        { kind: 'anchor', anchor, retainAnchor: true },
        false
      );
    }
  }, [anchorCaptureRef, book, locationRef, navigateToTarget, setTurnRequest]);

  const handleModeSwitch = (nextMode: ReadingMode) => {
    if (nextMode === settings.readingMode) return;
    preserveReadingAnchor();
    updateSettings((prev) => ({ ...prev, readingMode: nextMode }));
  };

  const handleLayoutChange = (layout: DocumentLayout) => {
    if (layout === documentLayout) return;
    preserveReadingAnchor();
    setDocumentLayout(layout);
    setShowInfo(false);
  };
  return { handleModeSwitch, handleLayoutChange, preserveReadingAnchor };
}

export function useReaderPageTurns(
  { chapterIndex, setTurnRequest, turnSeqRef }: ReaderBookState,
  { fixedPages }: ReaderModeState,
  { navigateToTarget }: ReaderNavigation
) {
  const requestPageTurn = useCallback(
    (direction: 'prev' | 'next', lines?: number) => {
      if (fixedPages) {
        navigateToTarget(chapterIndex + (direction === 'next' ? 1 : -1), { kind: 'start' }, false);
        return;
      }
      turnSeqRef.current += 1;
      setTurnRequest({ direction, seq: turnSeqRef.current, lines });
    },
    [fixedPages, chapterIndex, navigateToTarget, setTurnRequest, turnSeqRef]
  );
  return requestPageTurn;
}

export function useReaderTapZones(
  { isFullscreen, onFullscreenChange }: ReaderViewProps,
  { fixedPages, hasToc }: ReaderModeState,
  { settings }: ReaderPreferences,
  { handleNavBack }: ReaderNavigation,
  { setShowNavigation, setShowSearch }: ReaderOverlayState,
  {
    requestPageTurn,
    resetMobileChromeOffset,
    handleToggleBookmark,
  }: {
    requestPageTurn: ReturnType<typeof useReaderPageTurns>;
    resetMobileChromeOffset: () => void;
    handleToggleBookmark: () => void;
  }
) {
  const handleTapZone = useCallback(
    (zone: TapZoneKey) => {
      const action = settings.tapZones[zone];
      switch (action) {
        case 'nextPage':
          requestPageTurn('next');
          break;
        case 'prevPage':
          requestPageTurn('prev');
          break;
        case 'toggleChrome':
          if (isFullscreen) {
            resetMobileChromeOffset();
          }
          onFullscreenChange(!isFullscreen);
          break;
        case 'navBack':
          handleNavBack();
          break;
        case 'toc':
          if (hasToc) setShowNavigation(true);
          break;
        case 'search':
          if (!fixedPages) setShowSearch(true);
          break;
        case 'bookmark':
          handleToggleBookmark();
          break;
        case 'none':
        default:
          break;
      }
    },
    [
      settings.tapZones,
      requestPageTurn,
      onFullscreenChange,
      isFullscreen,
      resetMobileChromeOffset,
      handleNavBack,
      handleToggleBookmark,
      hasToc,
      fixedPages,
      setShowNavigation,
      setShowSearch,
    ]
  );
  return handleTapZone;
}

export function useReaderPin({ book, setBook }: ReaderBookState) {
  const handleTogglePin = useCallback(async () => {
    if (!book) return;
    const nextPinned = !book.isPinned;
    await new CacheManager().setPinned(book.pathHash, nextPinned);
    setBook({ ...book, isPinned: nextPinned });
  }, [book, setBook]);
  return handleTogglePin;
}
