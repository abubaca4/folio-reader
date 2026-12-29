import { useEffect, useMemo } from 'preact/hooks';
import { useI18n } from '@/i18n';
import { type BookChapterMetrics, buildChapterMetrics } from '@/reader/chapterMetrics';
import { createWakeLockController } from '@/reader/wakeLock';
import type { TocItem } from '@/types/book';
import { useReaderKeyboard } from './useReaderKeyboard';
import {
  readerModeState,
  useReaderBookState,
  useReaderOverlayState,
  useReaderPreferences,
  useReaderProgressState,
} from './readerViewState';
import { useReaderChrome } from '../chrome/useReaderChrome';
import {
  usePersistReaderState,
  useReaderToast,
  useReaderExitSave,
  useReaderLocationUpdate,
  useReaderBookmarkActions,
} from './useReaderProgress';
import { useReaderNavigation } from './useReaderNavigation';
import {
  useReaderSyncStatus,
  useAdoptedReaderState,
  useRemoteReaderCandidate,
  useReaderSyncEvents,
  useReaderManualSync,
} from './useReaderSync';
import {
  useReaderFootnotes,
  useReaderModeActions,
  useReaderPageTurns,
  useReaderTapZones,
  useReaderPin,
} from './useReaderActions';
import { useReaderChapterLifecycle } from './useReaderChapterLifecycle';
import type { ReaderViewProps } from '../ReaderView';

export function useReaderController(props: ReaderViewProps) {
  const { isFullscreen } = props;
  const i18n = useI18n();
  const { t } = i18n;

  const preferences = useReaderPreferences();
  const { settings } = preferences;
  const bookState = useReaderBookState();
  const { book, documentLayout, metricsChapters } = bookState;
  const progress = useReaderProgressState();

  const modes = readerModeState(book, documentLayout, settings);
  const overlays = useReaderOverlayState(book);
  const syncStatus = useReaderSyncStatus();

  const toast = useReaderToast();

  const chrome = useReaderChrome(props, settings, bookState, modes);

  const metrics: BookChapterMetrics = useMemo(
    () =>
      book
        ? buildChapterMetrics(book, metricsChapters, settings.charsPerPage)
        : {
            chapterCount: 1,
            weights: [1024],
            cumulativeStarts: [0],
            totalWeight: 1024,
            totalVirtualPages: 1,
            charsPerPage: settings.charsPerPage,
          },
    [book, metricsChapters, settings.charsPerPage]
  );

  useEffect(() => {
    const wakeController = createWakeLockController();
    void wakeController.setEnabled(settings.typography.wakeLock);
    return () => {
      void wakeController.release();
    };
  }, [settings.typography.wakeLock]);

  const persistBookStateNow = usePersistReaderState(bookState, progress);

  const chapterLifecycle = useReaderChapterLifecycle({
    props,
    bookState,
    modes,
    toast,
    overlays,
    progress,
    persistBookStateNow,
    t,
  });
  const { followLocation } = chapterLifecycle;

  useReaderExitSave(toast, persistBookStateNow);

  const handleLocationChange = useReaderLocationUpdate(
    bookState,
    progress,
    followLocation,
    metrics,
    persistBookStateNow
  );

  const navigation = useReaderNavigation(bookState, progress, modes, metrics);

  const commands = useReaderCommands({
    props,
    bookState,
    progress,
    modes,
    preferences,
    overlays,
    toast,
    syncStatus,
    navigation,
    metrics,
    persistBookStateNow,
    resetMobileChromeOffset: chrome.resetMobileChromeOffset,
    t,
  });
  return {
    i18n,
    preferences,
    bookState,
    progress,
    modes,
    overlays,
    syncStatus,
    toast,
    chrome,
    metrics,
    chapterLifecycle,
    navigation,
    ...readerSummary(progress, bookState, chapterLifecycle, t),
    ...readerFullscreenControls(settings, modes.fixedPages, chrome.isMobileViewport, isFullscreen),
    actions: {
      persistBookStateNow,
      handleLocationChange,
      ...commands,
    },
  };
}

export interface ReaderPresentationProps {
  model: ReturnType<typeof useReaderController>;
  props: ReaderViewProps;
}

function readerSummary(
  { location, bookmarks }: ReturnType<typeof useReaderProgressState>,
  { book, chapterIndex }: ReturnType<typeof useReaderBookState>,
  { chapter }: ReturnType<typeof useReaderChapterLifecycle>,
  t: ReturnType<typeof useI18n>['t']
) {
  const currentPercent = location?.globalPercent ?? 0;
  const activeBookmark = bookmarks.some(
    (b) =>
      b.anchor.chapterIndex === chapterIndex &&
      Math.abs(b.anchor.globalPercent - currentPercent) < 0.25
  );
  const currentChapterTitle =
    location?.chapterTitle ||
    chapter?.title ||
    (book ? findTocTitle(book.toc, chapterIndex) : undefined) ||
    t('reader.chapterOf', {
      current: chapterIndex + 1,
      total: Math.max(1, book?.chapterCount ?? 1),
    });
  return { currentPercent, activeBookmark, currentChapterTitle };
}

function readerFullscreenControls(
  settings: ReturnType<typeof useReaderPreferences>['settings'],
  fixedPages: boolean,
  isMobileViewport: boolean,
  isFullscreen: boolean
) {
  const hasFullscreenTapZone =
    settings.enableTapZones && Object.values(settings.tapZones).includes('toggleChrome');
  const showFullscreenButton = fixedPages || !(isMobileViewport && hasFullscreenTapZone);
  const showExitFullscreenButton = isFullscreen && showFullscreenButton;
  return { showFullscreenButton, showExitFullscreenButton };
}

function findTocTitle(items: TocItem[], targetIndex: number): string | undefined {
  for (const item of items) {
    if (item.children.length > 0) {
      const nested = findTocTitle(item.children, targetIndex);
      if (nested) return nested;
    }
    if (item.chapterIndex === targetIndex) {
      return item.title;
    }
  }
  return undefined;
}

function useReaderCommands({
  props,
  bookState,
  progress,
  modes,
  preferences,
  overlays,
  toast,
  syncStatus,
  navigation,
  metrics,
  persistBookStateNow,
  resetMobileChromeOffset,
  t,
}: {
  props: ReaderViewProps;
  bookState: ReturnType<typeof useReaderBookState>;
  progress: ReturnType<typeof useReaderProgressState>;
  modes: ReturnType<typeof readerModeState>;
  preferences: ReturnType<typeof useReaderPreferences>;
  overlays: ReturnType<typeof useReaderOverlayState>;
  toast: ReturnType<typeof useReaderToast>;
  syncStatus: ReturnType<typeof useReaderSyncStatus>;
  navigation: ReturnType<typeof useReaderNavigation>;
  metrics: BookChapterMetrics;
  persistBookStateNow: ReturnType<typeof usePersistReaderState>;
  resetMobileChromeOffset: () => void;
  t: ReturnType<typeof useI18n>['t'];
}) {
  const applyAdoptedRemoteState = useAdoptedReaderState(
    bookState,
    progress,
    navigation,
    syncStatus,
    metrics
  );

  useRemoteReaderCandidate(props, bookState, progress, applyAdoptedRemoteState);

  useReaderSyncEvents(bookState, progress, navigation, syncStatus, applyAdoptedRemoteState, t);

  const handleOpenFootnote = useReaderFootnotes(bookState, overlays);

  const { handleToggleBookmark, handleDeleteBookmark } = useReaderBookmarkActions(
    bookState,
    progress,
    modes,
    overlays,
    toast,
    { persistBookStateNow, t }
  );

  const handleManualSync = useReaderManualSync(
    bookState,
    syncStatus,
    toast,
    persistBookStateNow,
    t
  );

  const { handleModeSwitch, handleLayoutChange } = useReaderModeActions(
    bookState,
    progress,
    preferences,
    navigation,
    overlays
  );

  const requestPageTurn = useReaderPageTurns(bookState, modes, navigation);

  const handleTapZone = useReaderTapZones(props, modes, preferences, navigation, overlays, {
    requestPageTurn,
    resetMobileChromeOffset,
    handleToggleBookmark,
  });

  const handleTogglePin = useReaderPin(bookState);

  useReaderKeyboard({
    ...overlays,
    ...modes,
    ...props,
    book: bookState.book,
    requestPageTurn,
    handleManualSync,
  });
  return {
    handleOpenFootnote,
    handleToggleBookmark,
    handleDeleteBookmark,
    handleManualSync,
    handleModeSwitch,
    handleLayoutChange,
    handleTapZone,
    handleTogglePin,
  };
}
