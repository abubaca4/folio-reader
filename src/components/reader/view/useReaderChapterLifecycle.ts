import { resolveChapterIndexForAnchor } from '@/reader/anchor';
import type { BookMetadata, BookStateRecord } from '@/types/book';
import type { PaginatedTarget } from '../PaginatedView';
import { useCallback, useEffect } from 'preact/hooks';
import { useI18n } from '@/i18n';
import { formatReaderBookOpenFallback, showBookOpenError } from '@/i18n/bookOpenError';
import { getAnchorSignature } from '@/reader/session/readReaderEdition';
import { loadReaderChapters, selectReaderChapter } from '@/reader/session/readerChapter';
import { useReaderRefresh } from '@/reader/session/useReaderRefresh';
import { getCloudSyncEngine } from '@/sync';
import { openReaderBook } from './openReaderBook';
import type {
  ReaderBookState,
  ReaderOverlayState,
  ReaderModeState,
  ReaderProgressState,
} from './readerViewState';
import type { ReaderViewProps } from '../ReaderView';
import type { PersistReaderState, ReaderToast } from './useReaderProgress';

type ReaderTranslator = ReturnType<typeof useI18n>['t'];

type ReaderRefresh = ReturnType<typeof useReaderRefresh>;

function useReaderOpening(
  bookState: ReaderBookState,
  overlays: ReaderOverlayState,
  progress: ReaderProgressState,
  {
    pathHash,
    persistBookStateNow,
    refresh,
  }: {
    pathHash: string | undefined;
    persistBookStateNow: PersistReaderState;
    refresh: ReaderRefresh;
  },
  t: ReaderTranslator
) {
  const { setBook, setOpening, setErrorMsg } = bookState;
  const { saveTimerRef, settledChapterRef } = progress;
  const { refreshForOpen, recordBookOpen, revision } = refresh;
  const resetForOpen = useResetForOpen(bookState, overlays, progress);
  const applyOpenedEdition = useApplyOpenedEdition(bookState, progress);
  useEffect(() => {
    const controller = new AbortController();
    const active = () => !controller.signal.aborted;
    const route = window.location.hash;
    resetForOpen();
    void openReaderBook({
      pathHash,
      active,
      route,
      signal: controller.signal,
      refreshForOpen,
      recordBookOpen,
      onMissing: () => {
        setBook(null);
        setOpening(false);
      },
      onOpen: applyOpenedEdition,
      onError: (error) => {
        setBook(null);
        showBookOpenError(error, t, setErrorMsg, {
          fallback: formatReaderBookOpenFallback,
          showAbortError: true,
        });
        setOpening(false);
      },
    });

    return () => {
      controller.abort();
      settledChapterRef.current = null;
      if (saveTimerRef.current !== null) {
        window.clearTimeout(saveTimerRef.current);
        saveTimerRef.current = null;
      }
      void persistBookStateNow().then(() => getCloudSyncEngine()?.flushIfDirty());
    };
  }, [
    pathHash,
    persistBookStateNow,
    recordBookOpen,
    revision,
    refreshForOpen,
    t,
    setBook,
    setOpening,
    setErrorMsg,
    saveTimerRef,
    settledChapterRef,
    resetForOpen,
    applyOpenedEdition,
  ]);
}

function useResetForOpen(
  { setOpening, setErrorMsg, setMetricsChapters, setNavHistory }: ReaderBookState,
  {
    setShowDrawer,
    setShowNavigation,
    setShowSearch,
    setShowJump,
    setShowInfo,
    setActiveFootnote,
    setSearchState,
  }: ReaderOverlayState,
  {
    setLocation,
    locationRef,
    settledChapterRef,
    chapterFlushPendingRef,
    pendingJumpChapter,
  }: ReaderProgressState
) {
  return useCallback(() => {
    setOpening(true);
    setErrorMsg(null);
    setMetricsChapters(undefined);
    setShowDrawer(false);
    setShowNavigation(false);
    setShowSearch(false);
    setShowJump(false);
    setShowInfo(false);
    setActiveFootnote(null);
    setSearchState({ query: '', matches: [], activeIndex: -1 });
    setNavHistory([]);
    locationRef.current = null;
    setLocation(null);
    settledChapterRef.current = null;
    chapterFlushPendingRef.current = false;
    pendingJumpChapter.current = null;
  }, [
    setOpening,
    setErrorMsg,
    setMetricsChapters,
    setNavHistory,
    setLocation,
    locationRef,
    settledChapterRef,
    chapterFlushPendingRef,
    pendingJumpChapter,
    setShowDrawer,
    setShowNavigation,
    setShowSearch,
    setShowJump,
    setShowInfo,
    setActiveFootnote,
    setSearchState,
  ]);
}

function useApplyOpenedEdition(
  {
    setDocumentLayout,
    setMetricsChapters,
    targetRevisionRef,
    setBook,
    setChapterIndex,
    setContinuousBaseChapter,
    setNavTarget,
    setOpening,
  }: ReaderBookState,
  {
    bookmarkTombstonesRef,
    bookmarksRef,
    setBookmarks,
    unsavedPosition,
    sessionBaseUpdatedAtRef,
    localUpdatedAtRef,
    initialAnchorSigRef,
    handledRemoteRef,
  }: ReaderProgressState
): Parameters<typeof openReaderBook>[0]['onOpen'] {
  return useCallback(
    ({ metadata: meta, savedState, legacyChapters }, layout) => {
      setDocumentLayout(layout);
      setMetricsChapters(legacyChapters);
      bookmarkTombstonesRef.current = savedState?.bookmarkTombstones;
      bookmarksRef.current = savedState?.bookmarks ?? [];
      setBookmarks(bookmarksRef.current);
      unsavedPosition.current = false;

      const baseUpdatedAt = savedState?.updatedAt ?? 0;
      sessionBaseUpdatedAtRef.current = baseUpdatedAt;
      localUpdatedAtRef.current = baseUpdatedAt;
      initialAnchorSigRef.current = getAnchorSignature(savedState?.anchor);
      handledRemoteRef.current = null;

      const initial = initialReaderTarget(meta, savedState, ++targetRevisionRef.current);
      setBook(meta);
      setChapterIndex(initial.chapterIndex);
      setContinuousBaseChapter(initial.chapterIndex);
      setNavTarget(initial);
      setOpening(false);
      return baseUpdatedAt;
    },
    [
      setDocumentLayout,
      setMetricsChapters,
      targetRevisionRef,
      setBook,
      setChapterIndex,
      setContinuousBaseChapter,
      setNavTarget,
      setOpening,
      bookmarkTombstonesRef,
      bookmarksRef,
      setBookmarks,
      unsavedPosition,
      sessionBaseUpdatedAtRef,
      localUpdatedAtRef,
      initialAnchorSigRef,
      handledRemoteRef,
    ]
  );
}

function useReaderChapters(
  { book, setLoadedChapters, setErrorMsg }: ReaderBookState,
  chapterLoading: boolean,
  start: number,
  end: number,
  repairChapter: ReturnType<typeof useReaderRefresh>['repairChapter']
) {
  useEffect(() => {
    if (!book || !chapterLoading) return;
    const controller = new AbortController();
    void loadReaderChapters(book, start, end, {
      signal: controller.signal,
      repairChapter,
      setLoaded: setLoadedChapters,
      setError: setErrorMsg,
    });
    return () => controller.abort();
  }, [book, chapterLoading, start, end, repairChapter, setLoadedChapters, setErrorMsg]);
}

export function useReaderChapterLifecycle({
  props,
  bookState,
  modes,
  toast,
  overlays,
  progress,
  persistBookStateNow,
  t,
}: {
  props: ReaderViewProps;
  bookState: ReaderBookState;
  modes: ReaderModeState;
  toast: ReaderToast;
  overlays: ReaderOverlayState;
  progress: ReaderProgressState;
  persistBookStateNow: PersistReaderState;
  t: ReaderTranslator;
}) {
  const { sheet, readingMode } = modes;
  const { showToast } = toast;
  const { pathHash, automaticResume } = props;
  const { book, chapterIndex, loadedChapters, opening, navTarget } = bookState;
  const refresh = useReaderRefresh(showToast, pathHash, automaticResume);
  const { repairChapter, reloadBook } = refresh;
  const {
    start,
    end,
    chapter,
    flow,
    loading: chapterLoading,
    followLocation,
  } = selectReaderChapter({
    book,
    mode: readingMode,
    chapterIndex,
    targetIndex: navTarget.chapterIndex,
    sheet,
    opening,
    loaded: loadedChapters,
  });
  const loading = opening || chapterLoading;

  useReaderOpening(bookState, overlays, progress, { pathHash, persistBookStateNow, refresh }, t);
  useReaderChapters(bookState, chapterLoading, start, end, repairChapter);
  return { loading, chapter, flow, followLocation, repairChapter, reloadBook };
}

function initialReaderTarget(
  book: BookMetadata,
  state: BookStateRecord | undefined,
  revision: number
): PaginatedTarget {
  const anchor = state?.anchor;
  return anchor
    ? { kind: 'anchor', chapterIndex: resolveChapterIndexForAnchor(book, anchor), anchor, revision }
    : { kind: 'start', chapterIndex: 0, revision };
}
