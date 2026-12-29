import { useCallback, useEffect, useState } from 'preact/hooks';
import { useI18n } from '@/i18n';
import { translateTextState } from '@/parsers/refresh/translateTextState';
import { resolveChapterIndexForAnchor } from '@/reader/anchor';
import { type BookChapterMetrics, globalPercentToLocation } from '@/reader/chapterMetrics';
import { saveReaderState } from '@/reader/session/saveReaderState';
import { getAnchorSignature, reconcileReaderEdition } from '@/reader/session/readReaderEdition';
import { formatCloudError, getConnectionStore } from '@/storage';
import { getCloudSyncEngine, resolveStateConflict } from '@/sync';
import { mergeBookmarks, samePosition } from '@/sync/conflictResolution';
import type { BookMetadata, BookStateRecord } from '@/types/book';
import type { ReaderBookState, ReaderProgressState } from './readerViewState';
import type { ReaderViewProps } from '../ReaderView';
import type { ReaderNavigation } from './useReaderNavigation';
import type { PersistReaderState, ReaderToast } from './useReaderProgress';

type ReaderTranslator = ReturnType<typeof useI18n>['t'];

export function useReaderSyncStatus() {
  const [lastSyncAt, setLastSyncAt] = useState<number | null>(
    () => getCloudSyncEngine()?.getStatus().lastSyncAt ?? null
  );
  const [hasCloudSync, setHasCloudSync] = useState<boolean>(() =>
    Boolean(getConnectionStore().getActiveSyncProvider())
  );
  const [isSyncingCloud, setIsSyncingCloud] = useState<boolean>(false);
  const [syncError, setSyncError] = useState<string | undefined>(undefined);
  return {
    lastSyncAt,
    setLastSyncAt,
    hasCloudSync,
    setHasCloudSync,
    isSyncingCloud,
    setIsSyncingCloud,
    syncError,
    setSyncError,
  };
}

export type ReaderSyncStatus = ReturnType<typeof useReaderSyncStatus>;

export function useAdoptedReaderState(
  { book, bookRef }: ReaderBookState,
  {
    setBookmarks,
    saveTimerRef,
    bookmarksRef,
    bookmarkTombstonesRef,
    unsavedPosition,
    sessionBaseUpdatedAtRef,
    localUpdatedAtRef,
    initialAnchorSigRef,
    chapterFlushPendingRef,
  }: ReaderProgressState,
  { navigateToTarget }: ReaderNavigation,
  { setLastSyncAt }: ReaderSyncStatus,
  metrics: BookChapterMetrics
) {
  const applyReaderState = useCallback(
    (remote: BookStateRecord, previous?: BookStateRecord) => {
      if (!book) return;
      const movedDuringSync =
        unsavedPosition.current && (!previous || localUpdatedAtRef.current > previous.updatedAt);
      const marks = movedDuringSync
        ? mergeBookmarks(
            { bookmarks: bookmarksRef.current, bookmarkTombstones: bookmarkTombstonesRef.current },
            remote
          )
        : remote;
      bookmarkTombstonesRef.current = marks.bookmarkTombstones;
      bookmarksRef.current = marks.bookmarks ?? [];
      setBookmarks(bookmarksRef.current);
      sessionBaseUpdatedAtRef.current =
        getCloudSyncEngine()?.getSessionBaseUpdatedAt(book.pathHash) ?? remote.updatedAt;
      // A turn made during upload may still be waiting for the local save debounce.
      if (movedDuringSync) return;
      localUpdatedAtRef.current = remote.updatedAt;
      initialAnchorSigRef.current = getAnchorSignature(remote.anchor);
      unsavedPosition.current = false;
      chapterFlushPendingRef.current = false;
      if (saveTimerRef.current !== null) window.clearTimeout(saveTimerRef.current);
      setLastSyncAt(Date.now());
      if (previous && samePosition(previous, remote)) return;
      if (remote.anchor) {
        const idx = resolveChapterIndexForAnchor(book, remote.anchor);
        navigateToTarget(idx, { kind: 'anchor', anchor: remote.anchor }, false);
      } else {
        const loc = globalPercentToLocation(metrics, remote.percent);
        navigateToTarget(
          loc.chapterIndex,
          { kind: 'fraction', fraction: loc.chapterFraction },
          false
        );
      }
    },
    [
      book,
      metrics,
      navigateToTarget,
      sessionBaseUpdatedAtRef,
      unsavedPosition,
      saveTimerRef,
      bookmarksRef,
      setBookmarks,
      chapterFlushPendingRef,
      bookmarkTombstonesRef,
      initialAnchorSigRef,
      localUpdatedAtRef,
      setLastSyncAt,
    ]
  );

  const applyAdoptedRemoteState = useCallback(
    (remote: BookStateRecord, previous?: BookStateRecord) => {
      const translated = book && translateTextState(book, remote);
      if (!translated) return applyReaderState(remote, previous);
      const startedAt = localUpdatedAtRef.current;
      void translated
        .then((state) => {
          if (bookRef.current === book && localUpdatedAtRef.current === startedAt)
            applyReaderState(state, previous);
        })
        .catch(() => {
          if (bookRef.current === book && localUpdatedAtRef.current === startedAt)
            applyReaderState(remote, previous);
        });
    },
    [book, applyReaderState, localUpdatedAtRef, bookRef]
  );
  return applyAdoptedRemoteState;
}

export function useRemoteReaderCandidate(
  { remoteStateCandidate }: ReaderViewProps,
  { book, bookRef }: ReaderBookState,
  {
    locationRef,
    bookmarksRef,
    bookmarkTombstonesRef,
    sessionBaseUpdatedAtRef,
    localUpdatedAtRef,
    handledRemoteRef,
  }: ReaderProgressState,
  applyAdoptedRemoteState: ReturnType<typeof useAdoptedReaderState>
) {
  useEffect(() => {
    if (!book || !remoteStateCandidate || remoteStateCandidate.pathHash !== book.pathHash) return;
    if (handledRemoteRef.current === remoteStateCandidate) return;
    handledRemoteRef.current = remoteStateCandidate;

    const currentLoc = locationRef.current;
    const localState: BookStateRecord = {
      pathHash: book.pathHash,
      updatedAt: localUpdatedAtRef.current,
      percent: currentLoc?.globalPercent ?? 0,
      anchor: currentLoc?.anchor,
      bookmarks: bookmarksRef.current,
      bookmarkTombstones: bookmarkTombstonesRef.current,
    };
    const res = resolveStateConflict(
      sessionBaseUpdatedAtRef.current,
      localState,
      remoteStateCandidate
    );
    void saveReaderState(book, res.winner).then((saved) => {
      if (saved && bookRef.current === book) applyAdoptedRemoteState(res.winner, localState);
    });
  }, [
    book,
    remoteStateCandidate,
    applyAdoptedRemoteState,
    bookRef,
    handledRemoteRef,
    sessionBaseUpdatedAtRef,
    locationRef,
    localUpdatedAtRef,
    bookmarksRef,
    bookmarkTombstonesRef,
  ]);
}

export function useReaderSyncEvents(
  { book, setBook, setMetricsChapters, chapterIndexRef, bookRef }: ReaderBookState,
  {
    setLocation,
    locationRef,
    setBookmarks,
    bookmarksRef,
    bookmarkTombstonesRef,
    unsavedPosition,
    settledChapterRef,
    chapterFlushPendingRef,
    pendingJumpChapter,
  }: ReaderProgressState,
  { navigateToTarget }: ReaderNavigation,
  syncStatus: ReaderSyncStatus,
  applyAdoptedRemoteState: ReturnType<typeof useAdoptedReaderState>,
  t: ReaderTranslator
) {
  const { setHasCloudSync } = syncStatus;
  const publishStatus = usePublishSyncStatus(syncStatus, t);
  useEffect(() => {
    const connStore = getConnectionStore();
    setHasCloudSync(Boolean(connStore.getActiveSyncProvider()));
    const unsubConn = connStore.subscribe(() => {
      setHasCloudSync(Boolean(connStore.getActiveSyncProvider()));
    });

    const engine = getCloudSyncEngine();
    if (!engine) {
      return () => unsubConn();
    }
    publishStatus(engine.getStatus());

    let active = true;
    const adoptEdition = (updatedMeta: BookMetadata, updatedState?: BookStateRecord) => {
      if (!active || !book || bookRef.current !== book || updatedMeta.pathHash !== book.pathHash)
        return;
      bookRef.current = updatedMeta;
      unsavedPosition.current = false;
      locationRef.current = null;
      pendingJumpChapter.current = null;
      settledChapterRef.current = null;
      chapterFlushPendingRef.current = false;
      setLocation(null);
      bookmarksRef.current = updatedState?.bookmarks ?? [];
      bookmarkTombstonesRef.current = updatedState?.bookmarkTombstones;
      setBookmarks(bookmarksRef.current);
      setMetricsChapters(undefined);
      setBook(updatedMeta);
      const anchor = updatedState?.anchor;
      if (anchor) {
        navigateToTarget(
          resolveChapterIndexForAnchor(updatedMeta, anchor),
          { kind: 'anchor', anchor },
          false,
          updatedMeta
        );
      } else {
        navigateToTarget(chapterIndexRef.current, { kind: 'start' }, false, updatedMeta);
      }
    };
    const unsubEngine = engine.subscribeEvents({
      onStatusChange: publishStatus,
      onRemoteStateAdopted: (remote, previous) => {
        if (book && remote.pathHash === book.pathHash) {
          applyAdoptedRemoteState(remote, previous);
        }
      },
      onRemoteBookUpdated: adoptEdition,
    });
    if (book) void reconcileReaderEdition(book, adoptEdition).catch(() => {});
    return () => {
      active = false;
      unsubConn();
      unsubEngine();
    };
  }, [
    book,
    applyAdoptedRemoteState,
    navigateToTarget,
    publishStatus,
    setLocation,
    pendingJumpChapter,
    unsavedPosition,
    bookmarksRef,
    setHasCloudSync,
    bookRef,
    bookmarkTombstonesRef,
    setBookmarks,
    setBook,
    setMetricsChapters,
    locationRef,
    settledChapterRef,
    chapterIndexRef,
    chapterFlushPendingRef,
  ]);
}

export function useReaderManualSync(
  { bookRef }: ReaderBookState,
  { setLastSyncAt }: ReaderSyncStatus,
  { showToast }: ReaderToast,
  persistBookStateNow: PersistReaderState,
  t: ReaderTranslator
) {
  const handleManualSync = useCallback(() => {
    const syncEngine = getCloudSyncEngine();
    const activeBook = bookRef.current;
    const cloudConfigured = Boolean(getConnectionStore().getActiveSyncProvider());

    if (!syncEngine || !cloudConfigured) {
      void persistBookStateNow();
      showToast(t('reader.syncSavedLocal'));
      return;
    }

    showToast(t('reader.syncSavedLocal'));
    void (async () => {
      try {
        await persistBookStateNow();
        if (activeBook) {
          await syncEngine.markBookStateDirty(activeBook.pathHash);
        }
        const res = await syncEngine.syncNow({ forcePull: true, fullPush: true });
        if (res.outcome === 'synced') {
          if (res.lastSyncAt) setLastSyncAt(res.lastSyncAt);
          showToast(
            res.failedBookUpdates
              ? t('reader.bookUpdatesPending', { count: res.failedBookUpdates })
              : t('reader.syncCompletedCloud')
          );
        } else if (res.outcome === 'unauthenticated') {
          showToast(t('library.cloudNotConnectedError'));
        } else if (res.outcome === 'error') {
          showToast(formatCloudError(res, t));
        }
      } catch (err) {
        console.error('[ReaderView] Manual sync failed:', err);
        showToast(formatCloudError(err, t));
      }
    })();
  }, [persistBookStateNow, showToast, t, setLastSyncAt, bookRef]);
  return handleManualSync;
}

type ReaderCloudStatus = ReturnType<
  NonNullable<ReturnType<typeof getCloudSyncEngine>>['getStatus']
>;

function usePublishSyncStatus(
  { setLastSyncAt, setIsSyncingCloud, setSyncError }: ReaderSyncStatus,
  t: ReaderTranslator
) {
  return useCallback(
    (status: ReaderCloudStatus) => {
      setLastSyncAt(status.lastSyncAt);
      setIsSyncingCloud(status.isSyncing);
      setSyncError(
        status.lastError || status.lastErrorCode
          ? formatCloudError(
              {
                errorCode: status.lastErrorCode,
                errorProvider: status.lastErrorProvider,
              },
              t
            )
          : undefined
      );
    },
    [setLastSyncAt, setIsSyncingCloud, setSyncError, t]
  );
}
