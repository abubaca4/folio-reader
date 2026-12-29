import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import { useI18n } from '@/i18n';
import { type BookChapterMetrics } from '@/reader/chapterMetrics';
import { saveReaderState } from '@/reader/session/saveReaderState';
import { getAnchorSignature } from '@/reader/session/readReaderEdition';
import { withTextLocation } from '@/reader/session/readerLocation';
import { getCloudSyncEngine, upsertLocalProgressIndexForBook } from '@/sync';
import type { BookmarkItem, BookStateRecord } from '@/types/book';
import type { ReaderLocationUpdate } from '@/types/reader';
import type {
  ReaderBookState,
  ReaderOverlayState,
  ReaderModeState,
  ReaderProgressState,
} from './readerViewState';

type ReaderTranslator = ReturnType<typeof useI18n>['t'];

export function usePersistReaderState(
  { bookRef }: ReaderBookState,
  {
    locationRef,
    stateWriteRef,
    bookmarksRef,
    bookmarkTombstonesRef,
    unsavedPosition,
    localUpdatedAtRef,
  }: ReaderProgressState
) {
  const persistBookStateNow = useCallback(
    async (explicitBookmarks?: BookmarkItem[], explicitUpdatedAt?: number) => {
      const activeBook = bookRef.current;
      const loc = locationRef.current;
      if (!activeBook || !loc || (!unsavedPosition.current && !explicitBookmarks)) {
        return stateWriteRef.current;
      }
      const moved = unsavedPosition.current;
      unsavedPosition.current = false;
      const bms = explicitBookmarks ?? bookmarksRef.current;
      const resolvedUpdatedAt =
        explicitUpdatedAt ??
        (localUpdatedAtRef.current > 0 ? localUpdatedAtRef.current : Date.now());
      const nextState: BookStateRecord = {
        pathHash: activeBook.pathHash,
        updatedAt: resolvedUpdatedAt,
        percent: loc.globalPercent,
        anchor: loc.anchor,
        bookmarks: bms,
        bookmarkTombstones: bookmarkTombstonesRef.current,
        syncBookId: activeBook.syncBookId,
      };
      const write = saveReaderState(activeBook, nextState, moved).then(async (saved) => {
        if (!saved) return;
        await getCloudSyncEngine()?.markBookStateDirty(activeBook.pathHash);
        await upsertLocalProgressIndexForBook(activeBook, nextState, { skipMetaWrite: true }).catch(
          () => {}
        );
      });
      stateWriteRef.current = write;
      try {
        await write;
      } finally {
        if (stateWriteRef.current === write) stateWriteRef.current = undefined;
      }
    },
    [
      stateWriteRef,
      unsavedPosition,
      bookmarksRef,
      localUpdatedAtRef,
      bookmarkTombstonesRef,
      locationRef,
      bookRef,
    ]
  );
  return persistBookStateNow;
}

export function useReaderToast() {
  const [toastMsg, setToastMsg] = useState<string | null>(null);

  const toastTimerRef = useRef<number | null>(null);
  const showToast = useCallback((msg: string) => {
    setToastMsg(msg);
    clearToastTimer(toastTimerRef);
    toastTimerRef.current = window.setTimeout(() => {
      setToastMsg(null);
    }, 2200);
  }, []);
  return { toastMsg, showToast, toastTimerRef };
}

export function useReaderExitSave(
  { toastTimerRef }: ReaderToast,
  persistBookStateNow: PersistReaderState
) {
  // Ensure visibilitychange/pagehide persist the current position
  // and THEN flush it: the engine's own hidden-flush listener is registered
  // earlier and would otherwise race ahead of this persist, leaving the
  // freshest position queued until the next periodic tick.
  useEffect(() => {
    const persistThenFlush = () => {
      void persistBookStateNow().then(() => getCloudSyncEngine()?.flushIfDirty());
    };
    const onVis = () => {
      if (document.visibilityState === 'hidden') {
        persistThenFlush();
      }
    };
    document.addEventListener('visibilitychange', onVis);
    window.addEventListener('pagehide', persistThenFlush);
    return () => {
      document.removeEventListener('visibilitychange', onVis);
      window.removeEventListener('pagehide', persistThenFlush);
      clearToastTimer(toastTimerRef);
    };
  }, [persistBookStateNow, toastTimerRef]);
}

export function useReaderLocationUpdate(
  { book, setChapterIndex, chapterIndexRef, bookRef }: ReaderBookState,
  {
    setLocation,
    locationRef,
    saveTimerRef,
    unsavedPosition,
    localUpdatedAtRef,
    initialAnchorSigRef,
    settledChapterRef,
    chapterFlushPendingRef,
    pendingJumpChapter,
  }: ReaderProgressState,
  followLocation: boolean,
  metrics: BookChapterMetrics,
  persistBookStateNow: PersistReaderState
) {
  const handleLocationChange = useCallback(
    (loc: ReaderLocationUpdate) => {
      if (!book || bookRef.current !== book) return;
      loc = withTextLocation(book, loc, metrics.cumulativeStarts);
      locationRef.current = loc;
      setLocation(loc);
      if (followLocation && loc.chapterIndex !== chapterIndexRef.current) {
        setChapterIndex(loc.chapterIndex);
      }

      const nextSig = getAnchorSignature(loc.anchor);
      const previousChapter = settledChapterRef.current;
      if (nextSig) settledChapterRef.current = loc.chapterIndex;
      if (initialAnchorSigRef.current === null && nextSig) {
        initialAnchorSigRef.current = nextSig;
      } else if (nextSig && nextSig !== initialAnchorSigRef.current) {
        unsavedPosition.current = true;
        initialAnchorSigRef.current = nextSig;
        localUpdatedAtRef.current = Math.max(Date.now(), localUpdatedAtRef.current + 1);
        if (previousChapter !== null && previousChapter !== loc.chapterIndex) {
          chapterFlushPendingRef.current = true;
        }
      }

      if (saveTimerRef.current !== null) {
        window.clearTimeout(saveTimerRef.current);
      }
      // A deliberate jump has one destination. Save it as soon as it renders,
      // even if the tab reloads before the normal scroll debounce expires.
      if (pendingJumpChapter.current === loc.chapterIndex && nextSig) {
        pendingJumpChapter.current = null;
        void persistBookStateNow();
      }
      saveTimerRef.current = window.setTimeout(() => {
        saveTimerRef.current = null;
        // Only a rendered location can schedule a chapter flush. The debounce
        // gives the destination time to settle before its anchor is queued.
        const flushChapter = chapterFlushPendingRef.current
          ? locationRef.current?.anchor?.chapterIndex
          : undefined;
        const write = persistBookStateNow();
        if (flushChapter === undefined) {
          void write;
          return;
        }
        chapterFlushPendingRef.current = false;
        const activePath = bookRef.current?.pathHash;
        void write.then(() => {
          if (
            flushChapter === settledChapterRef.current &&
            activePath === bookRef.current?.pathHash
          ) {
            return getCloudSyncEngine()?.flushIfDirtyThrottled(30_000);
          }
        });
      }, 450);
    },
    [
      book,
      followLocation,
      metrics,
      persistBookStateNow,
      pendingJumpChapter,
      saveTimerRef,
      bookRef,
      setLocation,
      settledChapterRef,
      unsavedPosition,
      setChapterIndex,
      chapterIndexRef,
      initialAnchorSigRef,
      localUpdatedAtRef,
      chapterFlushPendingRef,
      locationRef,
    ]
  );
  return handleLocationChange;
}

export function useReaderBookmarkActions(
  { book }: ReaderBookState,
  {
    locationRef,
    bookmarks,
    setBookmarks,
    bookmarksRef,
    bookmarkTombstonesRef,
    localUpdatedAtRef,
  }: ReaderProgressState,
  { isPlainText }: ReaderModeState,
  { setBookmarkRemoval }: ReaderOverlayState,
  { showToast }: ReaderToast,
  { persistBookStateNow, t }: { persistBookStateNow: PersistReaderState; t: ReaderTranslator }
) {
  const handleToggleBookmark = useCallback(() => {
    const loc = locationRef.current;
    if (!loc || !book) return;
    const existingIdx = bookmarks.findIndex(
      (b) =>
        b.anchor.chapterIndex === loc.chapterIndex &&
        Math.abs(b.anchor.globalPercent - loc.globalPercent) < 0.25
    );
    if (existingIdx >= 0) {
      const existing = bookmarks[existingIdx]!;
      setBookmarkRemoval({ id: existing.id, label: existing.label, pathHash: book.pathHash });
      return;
    }
    const bm: BookmarkItem = {
      id: crypto.randomUUID(),
      label: isPlainText
        ? book.title
        : loc.chapterTitle ||
          t('reader.chapterOf', { current: loc.chapterIndex + 1, total: book.chapterCount }),
      anchor: loc.anchor,
      createdAt: Date.now(),
    };
    const next = [bm, ...bookmarks];
    showToast(t('reader.bookmarkAdded'));
    bookmarksRef.current = next;
    setBookmarks(next);
    const now = Date.now();
    localUpdatedAtRef.current = now;
    void persistBookStateNow(next, now);
  }, [
    bookmarks,
    book,
    isPlainText,
    persistBookStateNow,
    showToast,
    t,
    bookmarksRef,
    locationRef,
    setBookmarkRemoval,
    setBookmarks,
    localUpdatedAtRef,
  ]);

  const handleDeleteBookmark = useCallback(
    (bmId: string) => {
      if (!bookmarksRef.current.some((bookmark) => bookmark.id === bmId)) return;
      bookmarkTombstonesRef.current = { ...bookmarkTombstonesRef.current, [bmId]: Date.now() };
      const next = bookmarksRef.current.filter((b) => b.id !== bmId);
      bookmarksRef.current = next;
      setBookmarks(next);
      const now = Date.now();
      localUpdatedAtRef.current = now;
      void persistBookStateNow(next, now);
    },
    [persistBookStateNow, bookmarksRef, bookmarkTombstonesRef, localUpdatedAtRef, setBookmarks]
  );
  return { handleToggleBookmark, handleDeleteBookmark };
}

export type PersistReaderState = ReturnType<typeof usePersistReaderState>;
export type ReaderToast = ReturnType<typeof useReaderToast>;

function clearToastTimer(timer: { current: number | null }) {
  if (timer.current !== null) window.clearTimeout(timer.current);
}
