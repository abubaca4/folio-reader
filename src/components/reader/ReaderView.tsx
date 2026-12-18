import { isFixedPageFormat } from '@/types/book';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import {
  AnimationIcon,
  BackHistoryIcon,
  BookmarkIcon,
  FontSizeIcon,
  FullscreenIcon,
  GlobeIcon,
  InfoIcon,
  LibraryIcon,
  MenuIcon,
  NextChapterIcon,
  PrevChapterIcon,
  ReadingModeIcon,
  SearchIcon,
  SettingsIcon,
  ThemeModeIcon,
  TocIcon,
} from '@/components/icons';
import { getRegisteredLocales, type LanguagePreference, useI18n } from '@/i18n';
import { BookParseError } from '@/parsers/bookParseError';
import {
  ensureLatestParserVersion,
  needsParserRefresh,
  translateTextState,
} from '@/parsers/parserClient';
import { resolveChapterIndexForAnchor } from '@/reader/anchor';
import { loadBookChapter, prefetchAdjacentChapters } from '@/reader/chapterLoader';
import {
  type BookChapterMetrics,
  buildChapterMetrics,
  computeGlobalPercent,
  getVirtualPageNumber,
  globalPercentToLocation,
  virtualPageToLocation,
} from '@/reader/chapterMetrics';
import {
  clampColumnWidthPx,
  computeNextHeaderOffset,
  setDocumentScrollY,
} from '@/reader/scrollChrome';
import { isTouchOrMobileViewport } from '@/reader/tapZones';
import { createWakeLockController } from '@/reader/wakeLock';
import { navigateTo } from '@/router/hashRouter';
import { useOverlayBackHandler } from '@/router/overlayHistory';
import {
  CacheManager,
  formatCloudError,
  getBookChapters,
  getBookMetadata,
  getBookState,
  getConnectionStore,
  getFootnote,
  listBooks,
  putBookState,
  updateDeviceSettings,
  useReaderSettings,
} from '@/storage';
import { getCloudSyncEngine, resolveStateConflict, upsertLocalProgressIndexForBook } from '@/sync';
import { mergeBookmarks, samePosition } from '@/sync/conflictResolution';
import { getFolioDB } from '@/storage/db';
import { getReaderViewportWidth, resolveReaderFontSizes } from '@/styles/themePresets';
import { normalizeBookLanguage } from '@/utils/bookLanguage';
import type {
  BookmarkItem,
  BookMetadata,
  BookStateRecord,
  ChapterRecord,
  FootnoteRecord,
  ReadingAnchor,
  TocItem,
} from '@/types/book';
import type {
  PageTurnAnimation,
  ReaderLocationUpdate,
  ReadingMode,
  SearchMatch,
  TapZoneKey,
} from '@/types/reader';
import { BookPropertiesModal } from './BookPropertiesModal';
import { lazyView } from '../lazyView';
import { ChapterScrollView } from './ChapterScrollView';
import { ContinuousScrollView } from './ContinuousScrollView';
import { FootnoteOverlay } from './FootnoteOverlay';
import { JumpToModal } from './JumpToModal';
import { type PaginatedTarget, PaginatedView } from './PaginatedView';
import { ChapterTickProgressBar, ReaderStatusBar } from './ReaderBars';
import { SearchModal } from './SearchModal';
import { TocModal } from './TocModal';

const PdfView = lazyView(() => import('./PdfView').then((module) => module.PdfView));

export const DESKTOP_EXIT_GUTTER_MIN_PX = 190;

export function resolveDesktopExitFullscreenCompact(params: {
  isMobileViewport: boolean;
  windowWidth: number;
  columnRight: number | null;
  desktopMaxWidthMode: 'auto' | 'custom';
  desktopMaxWidthPx: number;
}): boolean {
  if (params.isMobileViewport) return false;
  const safeWindowWidth = Math.max(0, params.windowWidth);
  const hasMeasuredRect =
    params.columnRight !== null && Number.isFinite(params.columnRight) && params.columnRight > 0;
  const effectiveColWidth =
    params.desktopMaxWidthMode === 'auto'
      ? safeWindowWidth
      : Math.min(
          clampColumnWidthPx(params.desktopMaxWidthPx, safeWindowWidth),
          Math.max(0, safeWindowWidth - 24)
        );
  const effectiveColumnRight = hasMeasuredRect
    ? params.columnRight!
    : Math.min(safeWindowWidth, safeWindowWidth / 2 + effectiveColWidth / 2);
  const rightGutter = Math.max(0, safeWindowWidth - effectiveColumnRight);
  return rightGutter < DESKTOP_EXIT_GUTTER_MIN_PX;
}

export type ThemeCycleMode = 'light' | 'dark' | 'auto';

export interface ReaderViewProps {
  pathHash?: string;
  themeMode: ThemeCycleMode;
  onCycleTheme: () => void;
  isFullscreen: boolean;
  onFullscreenChange: (fullscreen: boolean) => void;
  appShellRef?: { current: HTMLDivElement | null };
  onMobileCollapsibleChange?: (collapsible: boolean) => void;
  onDocumentScrollChange?: (documentScroll: boolean) => void;
  remoteStateCandidate?: BookStateRecord | null;
}

function getAnchorSignature(
  anchor?: Pick<ReadingAnchor, 'chapterIndex' | 'blockIndex' | 'charOffset'>
): string | null {
  if (!anchor) return null;
  return `${anchor.chapterIndex}:${anchor.blockIndex}:${anchor.charOffset}`;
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

export function ReaderView({
  pathHash,
  themeMode,
  onCycleTheme,
  isFullscreen,
  onFullscreenChange,
  appShellRef,
  onMobileCollapsibleChange,
  onDocumentScrollChange,
  remoteStateCandidate,
}: ReaderViewProps) {
  const { t, preference, setPreference } = useI18n();

  const [settings, updateSettings] = useReaderSettings();
  const [viewportWidth, setViewportWidth] = useState(getReaderViewportWidth);
  const fontSizes = resolveReaderFontSizes(settings, viewportWidth);
  useLayoutEffect(() => {
    const onResize = () => setViewportWidth(getReaderViewportWidth());
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);
  const changeBodySize = (update: (size: number) => number) =>
    updateDeviceSettings((prev) => {
      const { key, size, min, max } = resolveReaderFontSizes(prev).body;
      return { ...prev, [key]: Math.max(min, Math.min(max, update(size))) };
    });
  const [book, setBook] = useState<BookMetadata | null>(null);
  const [encodingRevision, setEncodingRevision] = useState(0);
  const [metricsChapters, setMetricsChapters] = useState<ChapterRecord[] | undefined>(undefined);
  const [chapterIndex, setChapterIndex] = useState(0);
  const [chapter, setChapter] = useState<ChapterRecord | null>(null);
  const loadedChapterBookRef = useRef<BookMetadata | null>(null);
  const [loading, setLoading] = useState(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const [navTarget, setNavTarget] = useState<PaginatedTarget>({
    kind: 'start',
    chapterIndex: 0,
    revision: 0,
  });
  const targetRevisionRef = useRef(0);
  const [continuousBaseChapter, setContinuousBaseChapter] = useState(0);

  const [turnRequest, setTurnRequest] = useState<{
    direction: 'prev' | 'next';
    seq: number;
    lines?: number;
  } | null>(null);
  const turnSeqRef = useRef(0);

  const [location, setLocation] = useState<ReaderLocationUpdate | null>(null);
  const locationRef = useRef<ReaderLocationUpdate | null>(null);
  const anchorCaptureRef = useRef<(() => ReadingAnchor | null) | null>(null);
  const [bookmarks, setBookmarks] = useState<BookmarkItem[]>([]);
  const [navHistory, setNavHistory] = useState<ReadingAnchor[]>([]);

  const [showDrawer, setShowDrawer] = useState(false);
  const [showNavigation, setShowNavigation] = useState(false);
  const [bookmarkRemoval, setBookmarkRemoval] = useState<{
    id: string;
    label: string;
    pathHash: string;
  } | null>(null);
  const isPlainText = book?.format === 'txt';
  const fixedPages = !!book && isFixedPageFormat(book.format);
  const noSections =
    isPlainText || (!!book && !book.toc.length && ['doc', 'docx', 'rtf'].includes(book.format));
  const firstTocItem = book?.toc[0];
  const hasToc =
    !!book &&
    (fixedPages
      ? book.toc.length > 0
      : !noSections &&
        (book.chapterCount > 1 ||
          book.toc.length > 1 ||
          !!firstTocItem?.children.length ||
          (book.format !== 'fb2' && !!firstTocItem?.anchorId)));
  const [showSearch, setShowSearch] = useState(false);
  const [showJump, setShowJump] = useState(false);
  const [showInfo, setShowInfo] = useState(false);
  const [activeFootnote, setActiveFootnote] = useState<{
    id: string;
    record: FootnoteRecord | null;
  } | null>(null);

  useOverlayBackHandler(Boolean(book && showDrawer), () => setShowDrawer(false));
  useOverlayBackHandler(Boolean(book && showNavigation), () => setShowNavigation(false));
  useOverlayBackHandler(Boolean(book && showSearch), () => setShowSearch(false));
  useOverlayBackHandler(Boolean(book && showJump), () => setShowJump(false));
  useOverlayBackHandler(Boolean(book && showInfo), () => setShowInfo(false));
  useOverlayBackHandler(Boolean(activeFootnote), () => setActiveFootnote(null));

  const [searchState, setSearchState] = useState<{
    query: string;
    matches: SearchMatch[];
    activeIndex: number;
  }>({ query: '', matches: [], activeIndex: -1 });

  const [lastSyncAt, setLastSyncAt] = useState<number | null>(
    () => getCloudSyncEngine()?.getStatus().lastSyncAt ?? null
  );
  const [hasCloudSync, setHasCloudSync] = useState<boolean>(() =>
    Boolean(getConnectionStore().getActiveSyncProvider())
  );
  const [isSyncingCloud, setIsSyncingCloud] = useState<boolean>(false);
  const [syncError, setSyncError] = useState<string | undefined>(undefined);
  const [toastMsg, setToastMsg] = useState<string | null>(null);

  const [isMobileViewport, setIsMobileViewport] = useState<boolean>(() =>
    isTouchOrMobileViewport()
  );
  const [desktopExitCompact, setDesktopExitCompact] = useState<boolean>(false);

  const articleFrameRef = useRef<HTMLDivElement>(null);
  const saveTimerRef = useRef<number | null>(null);
  const stateWriteRef = useRef<Promise<void>>();
  const toastTimerRef = useRef<number | null>(null);
  const bookRef = useRef<BookMetadata | null>(null);
  const bookmarksRef = useRef<BookmarkItem[]>([]);
  const bookmarkTombstonesRef = useRef<BookStateRecord['bookmarkTombstones']>();
  const unsavedPosition = useRef(false);
  const chapterIndexRef = useRef(0);
  const readerShellRef = useRef<HTMLDivElement>(null);
  const compactHeaderRef = useRef<HTMLDivElement>(null);
  const bottomChromeRef = useRef<HTMLDivElement>(null);
  const topChromeHeightRef = useRef(0);
  const bottomOffsetRef = useRef(0);
  const bottomMaxOffsetRef = useRef(0);
  const sessionBaseUpdatedAtRef = useRef(0);
  const localUpdatedAtRef = useRef(0);
  const initialAnchorSigRef = useRef<string | null>(null);
  const handledRemoteRef = useRef<BookStateRecord | null>(null);
  const settledChapterRef = useRef<number | null>(null);
  const chapterFlushPendingRef = useRef(false);
  const pendingJumpChapter = useRef<number | null>(null);

  bookRef.current = book;
  bookmarksRef.current = bookmarks;
  chapterIndexRef.current = chapterIndex;

  const isDocumentScroll = Boolean(book && !fixedPages && settings.readingMode !== 'paginated');
  const isMobileCollapsible = Boolean(isDocumentScroll && isMobileViewport && !isFullscreen);

  useLayoutEffect(() => {
    if (typeof window === 'undefined') return;
    const measureExitGutter = () => {
      const mobile = isTouchOrMobileViewport();
      setIsMobileViewport(mobile);
      const colRight = articleFrameRef.current?.getBoundingClientRect().right ?? null;
      setDesktopExitCompact(
        resolveDesktopExitFullscreenCompact({
          isMobileViewport: mobile,
          windowWidth: window.innerWidth,
          columnRight: colRight,
          desktopMaxWidthMode: settings.desktopMaxWidthMode,
          desktopMaxWidthPx: settings.desktopMaxWidthPx,
        })
      );
    };

    measureExitGutter();
    window.addEventListener('resize', measureExitGutter);
    const frameEl = articleFrameRef.current;
    const ro =
      typeof ResizeObserver !== 'undefined' && frameEl
        ? new ResizeObserver(() => measureExitGutter())
        : null;
    if (ro && frameEl) ro.observe(frameEl);
    return () => {
      window.removeEventListener('resize', measureExitGutter);
      ro?.disconnect();
    };
  }, [
    isFullscreen,
    settings.desktopMaxWidthMode,
    settings.desktopMaxWidthPx,
    settings.extendedReadingArea,
    book?.pathHash,
  ]);

  const resetMobileChromeOffset = useCallback(() => {
    bottomOffsetRef.current = 0;
    const target = appShellRef?.current ?? readerShellRef.current;
    target?.style.setProperty('--mobile-bottom-offset', '0px');
    target?.classList.remove('mobile-chrome-hidden');
  }, [appShellRef]);

  useEffect(() => {
    onMobileCollapsibleChange?.(isMobileCollapsible);
  }, [isMobileCollapsible, onMobileCollapsibleChange]);

  useLayoutEffect(() => {
    onDocumentScrollChange?.(isDocumentScroll);
    if (!isDocumentScroll) {
      setDocumentScrollY(0);
    }
  }, [isDocumentScroll, onDocumentScrollChange]);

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
    book?.pathHash,
    appShellRef,
  ]);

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
    [isMobileCollapsible, appShellRef]
  );

  const getTopChromeInset = useCallback(() => {
    if (!isDocumentScroll) return 0;
    return topChromeHeightRef.current;
  }, [isDocumentScroll]);

  const getBottomChromeInset = useCallback(() => {
    if (!isDocumentScroll) return 0;
    return Math.max(0, bottomMaxOffsetRef.current - bottomOffsetRef.current);
  }, [isDocumentScroll]);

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

  const showToast = useCallback((msg: string) => {
    setToastMsg(msg);
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current);
    }
    toastTimerRef.current = window.setTimeout(() => {
      setToastMsg(null);
    }, 2200);
  }, []);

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
      const write = getFolioDB().then(async (db) => {
        const tx = db.transaction(['states', 'books'], 'readwrite');
        if (!(await tx.objectStore('books').get(activeBook.pathHash))) return;
        const current = await tx.objectStore('states').get(activeBook.pathHash);
        if (current) {
          Object.assign(nextState, mergeBookmarks(current, nextState));
          nextState.perBookOverrides = current.perBookOverrides;
          nextState.syncBookId ??= current.syncBookId;
          if (!moved) {
            nextState.percent = current.percent;
            nextState.anchor = current.anchor;
          }
        }
        await tx.objectStore('states').put(nextState);
        await tx.done;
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
    []
  );

  // Load selected book + saved state/anchor on pathHash change.
  useEffect(() => {
    let active = true;
    setLoading(true);
    setErrorMsg(null);
    setChapter(null);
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

    void (async () => {
      try {
        let meta: BookMetadata | undefined;
        if (pathHash) {
          meta = await getBookMetadata(pathHash);
        } else {
          const all = await listBooks();
          meta = all.find((book) => !book.cachedWithoutReading);
        }
        if (!active) return;
        if (!meta) {
          setBook(null);
          setLoading(false);
          return;
        }

        if (needsParserRefresh(meta)) {
          const name = meta.fileName;
          meta = await ensureLatestParserVersion(meta).catch((err: unknown) => {
            throw new BookParseError(name, err);
          });
          if (!active) return;
        }

        const [storedState, legacyChapters] = await Promise.all([
          getBookState(meta.pathHash),
          meta.format === 'fb2' && !meta.chapterWeights
            ? getBookChapters(meta.pathHash)
            : Promise.resolve(undefined),
        ]);
        if (!active) return;

        const savedState =
          storedState && ((await translateTextState(meta, storedState)) ?? storedState);
        if (!active) return;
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

        let startChapter = 0;
        let initial: PaginatedTarget = {
          kind: 'start',
          chapterIndex: 0,
          revision: ++targetRevisionRef.current,
        };
        if (savedState?.anchor) {
          startChapter = resolveChapterIndexForAnchor(meta, savedState.anchor);
          initial = {
            kind: 'anchor',
            chapterIndex: startChapter,
            anchor: savedState.anchor,
            revision: targetRevisionRef.current,
          };
        }

        setBook(meta);
        setChapterIndex(startChapter);
        setContinuousBaseChapter(startChapter);
        setNavTarget(initial);
        await new CacheManager().touchBookOpened(meta.pathHash);
        await upsertLocalProgressIndexForBook(meta.pathHash, savedState).catch(() => {});

        const syncEngine = getCloudSyncEngine();
        if (syncEngine) {
          void syncEngine.pullOpenedBookState(meta, baseUpdatedAt);
          void syncEngine.checkRemoteBookUpdate(meta).catch((err: unknown) => {
            if (active && err instanceof BookParseError) {
              showToast(t('reader.bookUpdateUnreadable', { name: err.fileName }));
            }
          });
        }
      } catch (err) {
        if (active) {
          setBook(null);
          setErrorMsg(
            err instanceof BookParseError
              ? t('library.unreadableBook', { name: err.fileName })
              : String(err)
          );
          setLoading(false);
        }
      }
    })();

    return () => {
      active = false;
      settledChapterRef.current = null;
      if (saveTimerRef.current !== null) {
        window.clearTimeout(saveTimerRef.current);
        saveTimerRef.current = null;
      }
      void persistBookStateNow().then(() => getCloudSyncEngine()?.flushIfDirty());
    };
  }, [pathHash, persistBookStateNow, encodingRevision, showToast, t]);

  // Load current chapter for Paginated and Chapter Scroll modes.
  useEffect(() => {
    if (!book) return;
    // Switching views can reuse the same chapter. Inserting a loading row
    // above it during alignment moves the target by the height of that row.
    // A replaced edition gets a new book object even at the same path.
    if (
      isFixedPageFormat(book.format) ||
      settings.readingMode === 'continuous-scroll' ||
      (loadedChapterBookRef.current === book && chapter?.chapterIndex === chapterIndex)
    ) {
      setLoading(false);
      return;
    }

    let active = true;
    setLoading(true);
    setErrorMsg(null);

    void (async () => {
      try {
        const ch = await loadBookChapter(book, chapterIndex);
        if (!active) return;
        loadedChapterBookRef.current = book;
        setChapter(ch ?? null);
        prefetchAdjacentChapters(book, chapterIndex);
      } catch (err) {
        if (active) {
          setErrorMsg(err instanceof Error ? err.message : String(err));
        }
      } finally {
        if (active) {
          setLoading(false);
        }
      }
    })();

    return () => {
      active = false;
    };
  }, [book, chapterIndex, chapter?.chapterIndex, settings.readingMode]);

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
      if (toastTimerRef.current !== null) {
        window.clearTimeout(toastTimerRef.current);
      }
    };
  }, [persistBookStateNow]);

  const handleLocationChange = useCallback(
    (loc: ReaderLocationUpdate) => {
      if (book?.format === 'txt') {
        loc = {
          ...loc,
          anchor: {
            ...loc.anchor,
            textEncoding: book.textEncoding,
            textOffset: (metrics.cumulativeStarts[loc.chapterIndex] ?? 0) + loc.anchor.charOffset,
          },
        };
      }
      locationRef.current = loc;
      setLocation(loc);
      if (
        loc.chapterIndex !== chapterIndexRef.current &&
        settings.readingMode === 'continuous-scroll'
      ) {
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
    [book, metrics, settings.readingMode, persistBookStateNow]
  );

  const navigateToTarget = useCallback(
    (
      targetIdx: number,
      target: Omit<PaginatedTarget, 'revision' | 'chapterIndex'>,
      pushHistory = true,
      targetBook = book
    ) => {
      if (!targetBook) return;
      if (pushHistory && locationRef.current?.anchor) {
        const prevAnchor = locationRef.current.anchor;
        setNavHistory((prev) => [...prev.slice(-24), prevAnchor]);
      }
      const clamped = Math.max(0, Math.min(targetBook.chapterCount - 1, targetIdx));
      const nextTarget: PaginatedTarget = {
        ...target,
        chapterIndex: clamped,
        revision: ++targetRevisionRef.current,
      };
      setChapterIndex(clamped);
      setContinuousBaseChapter(clamped);
      setNavTarget(nextTarget);
    },
    [book]
  );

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
    [book, metrics, navigateToTarget]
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
    [book, applyReaderState]
  );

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
    void putBookState(res.winner);
    applyAdoptedRemoteState(res.winner, localState);
  }, [book, remoteStateCandidate, applyAdoptedRemoteState]);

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
    const initialStatus = engine.getStatus();
    setLastSyncAt(initialStatus.lastSyncAt);
    setIsSyncingCloud(initialStatus.isSyncing);
    setSyncError(
      initialStatus.lastError || initialStatus.lastErrorCode
        ? formatCloudError(
            {
              errorCode: initialStatus.lastErrorCode,
              errorProvider: initialStatus.lastErrorProvider,
            },
            t
          )
        : undefined
    );

    const unsubEngine = engine.subscribeEvents({
      onStatusChange: (st) => {
        setLastSyncAt(st.lastSyncAt);
        setIsSyncingCloud(st.isSyncing);
        setSyncError(
          st.lastError || st.lastErrorCode
            ? formatCloudError(
                {
                  errorCode: st.lastErrorCode,
                  errorProvider: st.lastErrorProvider,
                },
                t
              )
            : undefined
        );
      },
      onRemoteStateAdopted: (remote, previous) => {
        if (book && remote.pathHash === book.pathHash) {
          applyAdoptedRemoteState(remote, previous);
        }
      },
      onRemoteBookUpdated: (updatedMeta, updatedState) => {
        if (!book || updatedMeta.pathHash !== book.pathHash) return;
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
        } else if (isFixedPageFormat(updatedMeta.format)) {
          navigateToTarget(chapterIndexRef.current, { kind: 'start' }, false, updatedMeta);
        }
      },
    });
    return () => {
      unsubConn();
      unsubEngine();
    };
  }, [book, applyAdoptedRemoteState, navigateToTarget, t]);

  const handleRequestChapter = useCallback(
    (targetIdx: number, targetEnd: boolean) => {
      navigateToTarget(targetIdx, { kind: targetEnd ? 'end' : 'start' }, false);
    },
    [navigateToTarget]
  );

  const handleNavBack = useCallback(() => {
    if (!book || navHistory.length === 0) return;
    const prevAnchor = navHistory[navHistory.length - 1]!;
    setNavHistory((prev) => prev.slice(0, -1));
    const idx = resolveChapterIndexForAnchor(book, prevAnchor);
    navigateToTarget(idx, { kind: 'anchor', anchor: prevAnchor }, false);
  }, [book, navHistory, navigateToTarget]);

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
    [book]
  );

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
  }, [bookmarks, book, isPlainText, persistBookStateNow, showToast, t]);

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
    [persistBookStateNow]
  );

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
  }, [persistBookStateNow, showToast, t]);

  const handleModeSwitch = useCallback(
    (nextMode: ReadingMode) => {
      if (nextMode === settings.readingMode) return;
      // Synchronously capture a live anchor from the currently mounted mode before unmounting it.
      const currentAnchor = anchorCaptureRef.current?.() ?? locationRef.current?.anchor;
      setTurnRequest(null);
      if (currentAnchor) {
        const idx = book ? resolveChapterIndexForAnchor(book, currentAnchor) : chapterIndex;
        setChapterIndex(idx);
        setContinuousBaseChapter(idx);
        setNavTarget({
          kind: 'anchor',
          chapterIndex: idx,
          anchor: currentAnchor,
          fromModeSwitch: true,
          revision: ++targetRevisionRef.current,
        });
      }
      updateSettings((prev) => ({ ...prev, readingMode: nextMode }));
    },
    [book, chapterIndex, settings.readingMode, updateSettings]
  );

  const requestPageTurn = useCallback(
    (direction: 'prev' | 'next', lines?: number) => {
      if (fixedPages) {
        navigateToTarget(chapterIndex + (direction === 'next' ? 1 : -1), { kind: 'start' }, false);
        return;
      }
      turnSeqRef.current += 1;
      setTurnRequest({ direction, seq: turnSeqRef.current, lines });
    },
    [fixedPages, chapterIndex, navigateToTarget]
  );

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
    ]
  );

  const handleTogglePin = useCallback(async () => {
    if (!book) return;
    const nextPinned = !book.isPinned;
    await new CacheManager().setPinned(book.pathHash, nextPinned);
    setBook({ ...book, isPinned: nextPinned });
  }, [book]);

  // Desktop keyboard controls (Section 6.6)
  useEffect(() => {
    if (!book) return;
    const anyModalOpen = Boolean(
      activeFootnote || showNavigation || showSearch || showJump || showInfo || showDrawer
    );

    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const inTextInput =
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable);

      if (
        !isFixedPageFormat(book.format) &&
        (e.ctrlKey || e.metaKey) &&
        e.key.toLowerCase() === 'f'
      ) {
        e.preventDefault();
        setShowSearch(true);
        return;
      }

      if (e.key === 'Escape') {
        if (showDrawer) {
          setShowDrawer(false);
          return;
        }
        if (!anyModalOpen && isFullscreen) {
          onFullscreenChange(false);
          return;
        }
      }

      if (anyModalOpen || inTextInput) return;
      if (
        isFixedPageFormat(book.format) &&
        (e.ctrlKey || e.metaKey || (e.key === ' ' && target?.tagName === 'BUTTON'))
      )
        return;

      if (e.key === 'ArrowRight' || e.key === 'PageDown' || e.key === ' ') {
        e.preventDefault();
        requestPageTurn('next');
      } else if (e.key === 'ArrowLeft' || e.key === 'PageUp') {
        e.preventDefault();
        requestPageTurn('prev');
      } else if (
        (e.key === 'ArrowDown' || e.key === 'ArrowUp') &&
        !isFixedPageFormat(book.format) &&
        settings.readingMode === 'paginated'
      ) {
        // One-line step in paginated mode; native scrolling in scroll modes.
        e.preventDefault();
        requestPageTurn(e.key === 'ArrowDown' ? 'next' : 'prev', 1);
      } else if (hasToc && e.key.toLowerCase() === 't') {
        e.preventDefault();
        setShowNavigation(true);
      } else if (e.key.toLowerCase() === 'f') {
        e.preventDefault();
        onFullscreenChange(!isFullscreen);
      } else if (e.key.toLowerCase() === 's') {
        e.preventDefault();
        handleManualSync();
      }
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
    settings.readingMode,
  ]);

  if (!book && !loading) {
    return (
      <section class="card" data-testid="reader-view">
        <h1>{t('nav.reader')}</h1>
        {errorMsg ? (
          <div role="alert" class="error-banner">
            {errorMsg}
          </div>
        ) : (
          <p>{t('reader.noBookSelected')}</p>
        )}
        <button type="button" class="primary-btn" onClick={() => navigateTo({ name: 'library' })}>
          {t('reader.backToLibrary')}
        </button>
      </section>
    );
  }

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

  const headerIndicator =
    noSections || fixedPages
      ? `[${getVirtualPageNumber(metrics, currentPercent)}/${metrics.totalVirtualPages}] ${book.title}`
      : settings.readingMode === 'paginated' && location
        ? `[${location.pageInChapter}/${location.totalPagesInChapter}] ${currentChapterTitle}`
        : `[${chapterIndex + 1}/${Math.max(1, book?.chapterCount ?? 1)}] ${currentChapterTitle}`;

  const jumpToLocation = ({
    chapterIndex: idx,
    chapterFraction: fraction,
  }: ReturnType<typeof globalPercentToLocation>) => {
    pendingJumpChapter.current = idx;
    if (!isPlainText) {
      navigateToTarget(idx, { kind: 'fraction', fraction });
      return;
    }
    const charCount = metrics.weights[idx] ?? 1;
    const charOffset = Math.round(charCount * fraction);
    if (charOffset <= 0 || charOffset >= charCount) {
      if (charOffset <= 0) navigateToTarget(idx, { kind: 'start' });
      else if (idx + 1 < metrics.chapterCount) {
        pendingJumpChapter.current = idx + 1;
        navigateToTarget(idx + 1, { kind: 'start' });
      } else navigateToTarget(idx, { kind: 'end' });
      return;
    }
    navigateToTarget(idx, {
      kind: 'anchor',
      anchor: {
        chapterId: book.chapterIds?.[idx] ?? '',
        chapterIndex: idx,
        blockIndex: 0,
        charOffset,
        contextBefore: '',
        contextAfter: '',
        globalPercent: computeGlobalPercent(metrics, idx, charOffset / charCount),
        updatedAt: Date.now(),
      },
    });
  };

  const layoutSignature = [
    settings.typography.body.fontFamily,
    settings.typography.body.bold,
    settings.typography.body.italic,
    settings.typography.body.letterSpacingEm,
    settings.typography.body.lineHeight,
    settings.typography.heading.fontFamily,
    fontSizes.heading.size,
    fontSizes.status.size,
    settings.typography.marginHorizontalPx,
    settings.typography.marginVerticalPx,
    settings.typography.paragraphIndentEm,
    settings.typography.paragraphSpacing,
    settings.typography.textAlign,
    settings.typography.hyphenation,
    settings.desktopMaxWidthMode,
    settings.desktopMaxWidthPx,
    settings.extendedReadingArea,
    settings.showHeaderInFullscreen,
    isFullscreen,
  ].join('|');

  const hasFullscreenTapZone =
    settings.enableTapZones && Object.values(settings.tapZones).includes('toggleChrome');
  const showFullscreenButton = fixedPages || !(isMobileViewport && hasFullscreenTapZone);
  const showExitFullscreenButton = isFullscreen && showFullscreenButton;

  return (
    <div
      ref={readerShellRef}
      class={`reader-shell ${fixedPages ? 'reader-pdf' : ''} ${isFullscreen ? 'reader-shell-fullscreen' : ''} ${isFullscreen && settings.extendedReadingArea ? 'reader-shell-extended' : ''} ${isDocumentScroll ? 'reader-shell-document-scroll' : ''} ${isMobileCollapsible ? 'reader-shell-collapsible' : ''}`}
      data-testid="reader-view"
      lang={normalizeBookLanguage(book?.language)}
    >
      {showExitFullscreenButton && !isMobileViewport && (
        <button
          type="button"
          class={`fullscreen-exit-pill fullscreen-exit-pill-desktop ${desktopExitCompact ? 'fullscreen-exit-pill-compact' : ''}`}
          data-testid="exit-fullscreen-btn"
          data-compact={desktopExitCompact ? 'true' : 'false'}
          aria-label={t('reader.exitFullscreen')}
          title={t('reader.exitFullscreen')}
          onClick={(e) => {
            (e.currentTarget as HTMLButtonElement).blur();
            onFullscreenChange(false);
          }}
        >
          {desktopExitCompact ? '×' : t('reader.exitFullscreen')}
        </button>
      )}

      <div
        ref={articleFrameRef}
        class="reader-article-frame"
        data-format={book?.format}
        onClickCapture={(event) => {
          if (book?.format !== 'docx' || !(event.target instanceof Element)) return;
          const link = event.target.closest<HTMLAnchorElement>('a[data-docx-chapter]');
          if (!link) return;
          event.preventDefault();
          event.stopPropagation();
          const index = Number(link.dataset.docxChapter);
          if (Number.isInteger(index) && index >= 0 && index < book.chapterCount) {
            navigateToTarget(index, { kind: 'fragment', anchorId: link.hash.slice(1) });
          }
        }}
      >
        {book && (!isFullscreen || settings.showHeaderInFullscreen) && (
          <div
            ref={compactHeaderRef}
            class="reader-compact-header"
            data-testid="reader-compact-header"
          >
            <span class="reader-compact-header-text">{headerIndicator}</span>
          </div>
        )}

        {showExitFullscreenButton && isMobileViewport && (
          <div class="fullscreen-exit-anchor">
            <button
              type="button"
              class="fullscreen-exit-pill"
              data-testid="exit-fullscreen-btn"
              aria-label={t('reader.exitFullscreen')}
              title={t('reader.exitFullscreen')}
              onClick={(e) => {
                (e.currentTarget as HTMLButtonElement).blur();
                onFullscreenChange(false);
              }}
            >
              {t('reader.exitFullscreen')}
            </button>
          </div>
        )}

        {loading && (
          <p class="reader-loading-state">
            {t(isPlainText ? 'reader.loadingText' : 'reader.loadingChapter')}
          </p>
        )}
        {errorMsg && <div class="error-banner">{errorMsg}</div>}

        {book && !errorMsg && fixedPages && (
          <PdfView
            key={[
              book.pathHash,
              book.opfsKey,
              book.contentHash,
              book.providerHash,
              book.addedAt,
            ].join(':')}
            book={book}
            index={chapterIndex}
            onPage={(index) => navigateToTarget(index, { kind: 'start' }, false)}
            onLocationChange={handleLocationChange}
          />
        )}

        {book &&
          !fixedPages &&
          !errorMsg &&
          settings.readingMode === 'paginated' &&
          chapter &&
          chapter.chapterIndex === chapterIndex && (
            <PaginatedView
              book={book}
              chapter={chapter}
              metrics={metrics}
              animation={settings.pageTurnAnimation}
              fontSize={fontSizes.body.size}
              layoutSignature={layoutSignature}
              initialTarget={navTarget}
              turnRequest={turnRequest}
              enableTapZones={settings.enableTapZones}
              enableSwipe={settings.enableSwipe}
              enablePinchZoom={settings.enablePinchZoom}
              onRequestChapter={handleRequestChapter}
              onLocationChange={handleLocationChange}
              onOpenFootnote={(id) => void handleOpenFootnote(id)}
              onTapZone={handleTapZone}
              onFontSizeChange={(nextSize) => changeBodySize(() => nextSize)}
              anchorCaptureRef={anchorCaptureRef}
            />
          )}

        {book &&
          !fixedPages &&
          !errorMsg &&
          settings.readingMode === 'chapter-scroll' &&
          chapter &&
          chapter.chapterIndex === chapterIndex && (
            <ChapterScrollView
              book={book}
              chapter={chapter}
              metrics={metrics}
              fontSize={fontSizes.body.size}
              animation={settings.pageTurnAnimation}
              enableTapZones={settings.enableTapZones}
              initialTarget={navTarget}
              turnRequest={turnRequest}
              onRequestChapter={handleRequestChapter}
              onLocationChange={handleLocationChange}
              onOpenFootnote={(id) => void handleOpenFootnote(id)}
              onTapZone={handleTapZone}
              anchorCaptureRef={anchorCaptureRef}
              onScrollDelta={handleScrollChromeDelta}
              getTopChromeInset={getTopChromeInset}
              getBottomChromeInset={getBottomChromeInset}
            />
          )}

        {book && !fixedPages && !errorMsg && settings.readingMode === 'continuous-scroll' && (
          <ContinuousScrollView
            book={book}
            initialChapterIndex={continuousBaseChapter}
            metrics={metrics}
            fontSize={fontSizes.body.size}
            animation={settings.pageTurnAnimation}
            enableTapZones={settings.enableTapZones}
            initialTarget={navTarget}
            turnRequest={turnRequest}
            onLocationChange={handleLocationChange}
            onOpenFootnote={(id) => void handleOpenFootnote(id)}
            onTapZone={handleTapZone}
            anchorCaptureRef={anchorCaptureRef}
            onScrollDelta={handleScrollChromeDelta}
            getTopChromeInset={getTopChromeInset}
            getBottomChromeInset={getBottomChromeInset}
          />
        )}
      </div>

      {book && (
        <div ref={bottomChromeRef} class="reader-bottom-chrome">
          {(!isFullscreen || settings.showProgressBarInFullscreen) && (
            <ChapterTickProgressBar
              metrics={metrics}
              globalPercent={currentPercent}
              showTicks={!noSections && !fixedPages}
              onClick={() => setShowJump(true)}
              onSeek={
                isMobileViewport
                  ? undefined
                  : (pct) => jumpToLocation(globalPercentToLocation(metrics, pct))
              }
            />
          )}

          {!isFullscreen && (
            <ReaderStatusBar
              book={book}
              metrics={metrics}
              globalPercent={currentPercent}
              hasCloudSync={hasCloudSync}
              lastSyncAt={lastSyncAt}
              isSyncing={isSyncingCloud}
              syncError={syncError}
              onManualSync={handleManualSync}
              onOpenJumpTo={() => setShowJump(true)}
            />
          )}

          {!isFullscreen && (
            <div class="reader-bottom-bar" data-testid="reader-bottom-bar">
              <div class="reader-bottom-bar-left">
                <button
                  type="button"
                  class="nav-btn bar-icon-btn"
                  data-testid="reader-library-btn"
                  aria-label={t('nav.library')}
                  title={t('nav.library')}
                  onClick={(e) => {
                    (e.currentTarget as HTMLButtonElement).blur();
                    navigateTo({ name: 'library' });
                  }}
                >
                  <LibraryIcon className="bar-icon" />
                  <span class="bottom-bar-label">{t('nav.library')}</span>
                </button>
                <button
                  type="button"
                  class="nav-btn bar-icon-btn"
                  data-testid="reader-menu-btn"
                  aria-label={t('reader.menu')}
                  title={t('reader.menu')}
                  onClick={(e) => {
                    (e.currentTarget as HTMLButtonElement).blur();
                    setShowDrawer((v) => !v);
                  }}
                >
                  <MenuIcon className="bar-icon" />
                  <span class="bottom-bar-label">{t('reader.menu')}</span>
                </button>
                <button
                  type="button"
                  class="nav-btn bar-icon-btn"
                  data-testid="reader-settings-btn"
                  aria-label={t('nav.settings')}
                  title={t('nav.settings')}
                  onClick={(e) => {
                    (e.currentTarget as HTMLButtonElement).blur();
                    navigateTo({ name: 'settings' });
                  }}
                >
                  <SettingsIcon className="bar-icon" />
                  <span class="bottom-bar-label">{t('nav.settings')}</span>
                </button>
                {navHistory.length > 0 && (
                  <button
                    type="button"
                    class="nav-btn bar-icon-btn"
                    data-testid="reader-back-history-btn"
                    aria-label={t('reader.navBack')}
                    title={t('reader.navBack')}
                    onClick={(e) => {
                      (e.currentTarget as HTMLButtonElement).blur();
                      handleNavBack();
                    }}
                  >
                    <BackHistoryIcon className="bar-icon" />
                  </button>
                )}
              </div>

              <div class="reader-bottom-bar-right">
                {showFullscreenButton && (
                  <button
                    type="button"
                    class="nav-btn bar-icon-btn"
                    data-testid="reader-fullscreen-btn"
                    aria-label={t('reader.fullscreen')}
                    title={t('reader.fullscreen')}
                    onClick={(e) => {
                      (e.currentTarget as HTMLButtonElement).blur();
                      onFullscreenChange(true);
                    }}
                  >
                    <FullscreenIcon className="bar-icon" />
                    <span class="bottom-bar-label">{t('reader.fullscreen')}</span>
                  </button>
                )}
                <button
                  type="button"
                  class="nav-btn bar-icon-btn"
                  data-testid="reader-theme-cycle-btn"
                  aria-label={`${t('theme.label')}: ${t(`theme.${themeMode}`)}`}
                  title={`${t('theme.label')}: ${t(`theme.${themeMode}`)}`}
                  onClick={(e) => {
                    (e.currentTarget as HTMLButtonElement).blur();
                    onCycleTheme();
                  }}
                >
                  <ThemeModeIcon mode={themeMode} className="bar-icon" />
                  <span class="bottom-bar-label">{t(`theme.${themeMode}`)}</span>
                </button>
                {hasToc && (
                  <button
                    type="button"
                    class="nav-btn bar-icon-btn"
                    data-testid="toggle-toc-btn"
                    aria-label={t('reader.toc')}
                    title={t('reader.toc')}
                    onClick={(e) => {
                      (e.currentTarget as HTMLButtonElement).blur();
                      setShowNavigation(true);
                    }}
                  >
                    <TocIcon className="bar-icon" />
                    <span class="bottom-bar-label">{t('reader.tocShort')}</span>
                  </button>
                )}
                {!fixedPages && (
                  <button
                    type="button"
                    class="nav-btn bar-icon-btn"
                    data-testid="reader-search-btn"
                    aria-label={t('reader.searchTitle')}
                    title={t('reader.searchTitle')}
                    onClick={(e) => {
                      (e.currentTarget as HTMLButtonElement).blur();
                      setShowSearch(true);
                    }}
                  >
                    <SearchIcon className="bar-icon" />
                    <span class="bottom-bar-label">{t('reader.searchShort')}</span>
                  </button>
                )}
                <button
                  type="button"
                  class={`nav-btn bar-icon-btn ${activeBookmark ? 'nav-btn-active' : ''}`}
                  data-testid="reader-bookmark-btn"
                  aria-pressed={activeBookmark}
                  aria-label={t('reader.bookmarkShort')}
                  title={t('reader.bookmarkShort')}
                  onClick={(e) => {
                    (e.currentTarget as HTMLButtonElement).blur();
                    handleToggleBookmark();
                  }}
                >
                  <BookmarkIcon active={activeBookmark} className="bar-icon" />
                  <span class="bottom-bar-label">{t('reader.bookmarkShort')}</span>
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      {toastMsg && (
        <div class="reader-toast" role="status" data-testid="reader-toast">
          {toastMsg}
        </div>
      )}

      {book && showDrawer && (
        <div
          class="drawer-backdrop"
          data-testid="reader-drawer-backdrop"
          onClick={(e) => {
            if (e.target === e.currentTarget) setShowDrawer(false);
          }}
        >
          <aside class="reader-drawer card" data-testid="reader-drawer">
            <div class="modal-header-row">
              <strong>{book.title}</strong>
              <button
                type="button"
                class="nav-btn"
                aria-label={t('common.close')}
                onClick={() => setShowDrawer(false)}
              >
                ×
              </button>
            </div>

            <div class="drawer-actions-col">
              {!hasToc && (
                <button
                  type="button"
                  class="nav-btn drawer-action-btn"
                  data-testid="reader-bookmarks-btn"
                  onClick={() => {
                    setShowDrawer(false);
                    setShowNavigation(true);
                  }}
                >
                  <BookmarkIcon active={false} className="bar-icon" />
                  <span>{t('reader.bookmarks')}</span>
                </button>
              )}
              <button
                type="button"
                class="nav-btn drawer-action-btn"
                data-testid="toggle-info-btn"
                onClick={() => {
                  setShowDrawer(false);
                  setShowInfo(true);
                }}
              >
                <InfoIcon className="bar-icon" />
                <span>{t('reader.metadata')}</span>
              </button>

              <hr class="drawer-divider" />

              {!fixedPages && (
                <label class="drawer-control-row">
                  <span class="drawer-control-label">
                    <ReadingModeIcon className="bar-icon" />
                    <span>{t('reader.modeLabel')}</span>
                  </span>
                  <select
                    id="reading-mode-select"
                    class="select-control"
                    data-testid="reading-mode-select"
                    value={settings.readingMode}
                    onChange={(e) => {
                      const el = e.currentTarget as HTMLSelectElement;
                      el.blur();
                      handleModeSwitch(el.value as ReadingMode);
                    }}
                  >
                    <option value="paginated">{t('reader.modePaginated')}</option>
                    <option value="chapter-scroll">
                      {t(isPlainText ? 'reader.modeTextScroll' : 'reader.modeChapterScroll')}
                    </option>
                    <option value="continuous-scroll">{t('reader.modeContinuousScroll')}</option>
                  </select>
                </label>
              )}

              {!fixedPages && settings.readingMode === 'paginated' && (
                <label class="drawer-control-row">
                  <span class="drawer-control-label">
                    <AnimationIcon className="bar-icon" />
                    <span>{t('reader.animationShort')}</span>
                  </span>
                  <select
                    class="select-control"
                    data-testid="page-animation-select"
                    value={settings.pageTurnAnimation}
                    onChange={(e) => {
                      const el = e.currentTarget as HTMLSelectElement;
                      el.blur();
                      updateSettings((prev) => ({
                        ...prev,
                        pageTurnAnimation: el.value as PageTurnAnimation,
                      }));
                    }}
                  >
                    <option value="slide">{t('reader.animationSlide')}</option>
                    <option value="fade">{t('reader.animationFade')}</option>
                    <option value="cover">{t('reader.animationCover')}</option>
                    <option value="none">{t('reader.animationNone')}</option>
                  </select>
                </label>
              )}

              <label class="drawer-control-row">
                <span class="drawer-control-label">
                  <GlobeIcon className="bar-icon" />
                  <span>{t('language.label')}</span>
                </span>
                <select
                  class="select-control"
                  data-testid="drawer-lang-select"
                  value={preference}
                  onChange={(e) => {
                    const el = e.currentTarget as HTMLSelectElement;
                    el.blur();
                    setPreference(el.value as LanguagePreference);
                  }}
                >
                  <option value="auto">{t('language.auto')}</option>
                  {getRegisteredLocales().map((loc) => (
                    <option key={loc.code} value={loc.code}>
                      {loc.nativeName}
                    </option>
                  ))}
                </select>
              </label>

              {!noSections && !fixedPages && book.chapterCount > 1 && (
                <div class="drawer-inline-row">
                  <button
                    type="button"
                    class="nav-btn drawer-action-btn"
                    data-testid="prev-chapter-btn"
                    disabled={chapterIndex <= 0}
                    onClick={() => {
                      setShowDrawer(false);
                      navigateToTarget(chapterIndex - 1, { kind: 'start' });
                    }}
                  >
                    <PrevChapterIcon className="bar-icon" />
                    <span>{t('reader.prevChapter')}</span>
                  </button>
                  <button
                    type="button"
                    class="nav-btn drawer-action-btn"
                    data-testid="next-chapter-btn"
                    disabled={chapterIndex >= book.chapterCount - 1}
                    onClick={() => {
                      setShowDrawer(false);
                      navigateToTarget(chapterIndex + 1, { kind: 'start' });
                    }}
                  >
                    <span>{t('reader.nextChapter')}</span>
                    <NextChapterIcon className="bar-icon" />
                  </button>
                </div>
              )}

              {!fixedPages && (
                <div class="drawer-inline-row">
                  <span class="drawer-control-label">
                    <FontSizeIcon className="bar-icon" />
                    <span>
                      {t('reader.fontSizeLabel')}: {fontSizes.body.size}px
                    </span>
                  </span>
                  <div class="search-nav-btns">
                    <button
                      type="button"
                      class="nav-btn"
                      data-testid="drawer-font-dec-btn"
                      disabled={fontSizes.body.size <= fontSizes.body.min}
                      onClick={() => changeBodySize((size) => size - 1)}
                    >
                      A-
                    </button>
                    <button
                      type="button"
                      class="nav-btn"
                      data-testid="drawer-font-inc-btn"
                      disabled={fontSizes.body.size >= fontSizes.body.max}
                      onClick={() => changeBodySize((size) => size + 1)}
                    >
                      A+
                    </button>
                  </div>
                </div>
              )}
            </div>
          </aside>
        </div>
      )}

      {book && showNavigation && (
        <TocModal
          book={book}
          metrics={metrics}
          bookmarksOnly={!hasToc}
          currentChapterIndex={chapterIndex}
          bookmarks={bookmarks}
          onSelectChapter={(idx, anchorId) =>
            navigateToTarget(
              idx,
              book.format !== 'fb2' && anchorId ? { kind: 'fragment', anchorId } : { kind: 'start' }
            )
          }
          onSelectBookmark={(bm) => {
            const idx = resolveChapterIndexForAnchor(book, bm.anchor);
            navigateToTarget(idx, { kind: 'anchor', anchor: bm.anchor });
          }}
          hasConfirmation={bookmarkRemoval !== null}
          onDeleteBookmark={(id) => {
            const bookmark = bookmarks.find((item) => item.id === id);
            if (bookmark)
              setBookmarkRemoval({ id, label: bookmark.label, pathHash: book.pathHash });
          }}
          onClose={() => setShowNavigation(false)}
        />
      )}

      {book && bookmarkRemoval?.pathHash === book.pathHash && (
        <ConfirmDialog
          title={t('reader.deleteBookmark')}
          message={t('reader.deleteBookmarkConfirm', { label: bookmarkRemoval.label })}
          confirmLabel={t('common.delete')}
          cancelLabel={t('common.cancel')}
          confirmDanger
          onCancel={() => setBookmarkRemoval(null)}
          onConfirm={() => {
            setBookmarkRemoval(null);
            handleDeleteBookmark(bookmarkRemoval.id);
            showToast(t('reader.bookmarkRemoved'));
          }}
        />
      )}

      {book && showSearch && (
        <SearchModal
          book={book}
          metrics={metrics}
          currentChapterIndex={chapterIndex}
          matches={searchState.matches}
          activeMatchIndex={searchState.activeIndex}
          query={searchState.query}
          onResultsChange={(query, matches, activeIndex) =>
            setSearchState({ query, matches, activeIndex })
          }
          onSelectMatch={(match, idx) => {
            setSearchState((prev) => ({ ...prev, activeIndex: idx }));
            const chId =
              book.chapterIds?.[match.chapterIndex] ??
              book.spineHrefs?.[match.chapterIndex] ??
              `sec-${match.chapterIndex}`;
            const anchor: ReadingAnchor = {
              chapterId: chId,
              chapterIndex: match.chapterIndex,
              blockIndex: match.blockIndex,
              charOffset: match.charOffset,
              contextBefore: match.contextBefore,
              contextAfter: match.contextAfter,
              globalPercent: match.globalPercent,
              updatedAt: Date.now(),
            };
            navigateToTarget(match.chapterIndex, { kind: 'anchor', anchor });
            setShowSearch(false);
          }}
          onClose={() => setShowSearch(false)}
        />
      )}

      {book && showJump && (
        <JumpToModal
          metrics={metrics}
          currentPercent={currentPercent}
          onJumpToPercent={(pct) => jumpToLocation(globalPercentToLocation(metrics, pct))}
          onJumpToPage={(pageOneBased) =>
            jumpToLocation(virtualPageToLocation(metrics, pageOneBased))
          }
          onClose={() => setShowJump(false)}
        />
      )}

      {book && showInfo && (
        <BookPropertiesModal
          book={book}
          beforeEncodingChange={() => persistBookStateNow()}
          onEncodingChange={() => setEncodingRevision((value) => value + 1)}
          onTogglePin={() => void handleTogglePin()}
          onClose={() => setShowInfo(false)}
        />
      )}

      {activeFootnote && (
        <FootnoteOverlay footnote={activeFootnote} onClose={() => setActiveFootnote(null)} />
      )}
    </div>
  );
}
