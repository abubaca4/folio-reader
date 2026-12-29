import { useLayoutEffect, useRef, useState } from 'preact/hooks';
import { hasChapterToc } from '@/reader/chapterMetrics';
import type { DocumentLayout } from '@/reader/session/documentLayout';
import type { LoadedReaderChapters } from '@/reader/session/readerChapter';
import { getReadingMode, hasNoSections } from '@/reader/session/readerFormat';
import { useOverlayBackHandler } from '@/router/overlayHistory';
import { loadDeviceSettings, saveDeviceSettings, useReaderSettings } from '@/storage';
import { getReaderViewportWidth, resolveReaderFontSizes } from '@/styles/themePresets';
import {
  isFixedPageFormat,
  type BookmarkItem,
  type BookMetadata,
  type BookStateRecord,
  type ChapterRecord,
  type FootnoteRecord,
  type ReadingAnchor,
} from '@/types/book';
import type { ReaderLocationUpdate, SearchMatch } from '@/types/reader';
import type { PaginatedTarget } from '../PaginatedView';

export function useReaderPreferences() {
  const [settings, updateSettings] = useReaderSettings();
  const [viewportWidth, setViewportWidth] = useState(getReaderViewportWidth);
  const fontSizes = resolveReaderFontSizes(settings, viewportWidth);
  useLayoutEffect(() => {
    const onResize = () => setViewportWidth(getReaderViewportWidth());
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);
  return { settings, updateSettings, fontSizes, changeBodySize };
}

function changeBodySize(update: (size: number) => number, beforeChange?: () => void) {
  const prev = loadDeviceSettings();
  const { key, size, min, max } = resolveReaderFontSizes(prev).body;
  const next = Math.max(min, Math.min(max, update(size)));
  if (next === size) return;
  beforeChange?.();
  saveDeviceSettings({ ...prev, [key]: next });
}

export type ReaderPreferences = ReturnType<typeof useReaderPreferences>;

export function useReaderBookState() {
  const [book, setBook] = useState<BookMetadata | null>(null);
  const [metricsChapters, setMetricsChapters] = useState<ChapterRecord[] | undefined>(undefined);
  const [chapterIndex, setChapterIndex] = useState(0);
  const [loadedChapters, setLoadedChapters] = useState<LoadedReaderChapters | null>(null);
  const [opening, setOpening] = useState(true);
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
  const [navHistory, setNavHistory] = useState<ReadingAnchor[]>([]);
  const [documentLayout, setDocumentLayout] = useState<DocumentLayout>('book');
  const bookRef = useRef<BookMetadata | null>(null);
  const chapterIndexRef = useRef(0);
  bookRef.current = book;
  chapterIndexRef.current = chapterIndex;
  return {
    book,
    setBook,
    metricsChapters,
    setMetricsChapters,
    chapterIndex,
    setChapterIndex,
    loadedChapters,
    setLoadedChapters,
    opening,
    setOpening,
    errorMsg,
    setErrorMsg,
    navTarget,
    setNavTarget,
    targetRevisionRef,
    continuousBaseChapter,
    setContinuousBaseChapter,
    turnRequest,
    setTurnRequest,
    turnSeqRef,
    navHistory,
    setNavHistory,
    documentLayout,
    setDocumentLayout,
    chapterIndexRef,
    bookRef,
  };
}

export type ReaderBookState = ReturnType<typeof useReaderBookState>;

export function useReaderProgressState() {
  const [location, setLocation] = useState<ReaderLocationUpdate | null>(null);
  const locationRef = useRef<ReaderLocationUpdate | null>(null);
  const anchorCaptureRef = useRef<(() => ReadingAnchor | null) | null>(null);
  const [bookmarks, setBookmarks] = useState<BookmarkItem[]>([]);
  const saveTimerRef = useRef<number | null>(null);
  const stateWriteRef = useRef<Promise<void> | undefined>(undefined);
  const bookmarksRef = useRef<BookmarkItem[]>([]);
  const bookmarkTombstonesRef = useRef<BookStateRecord['bookmarkTombstones']>(undefined);
  const unsavedPosition = useRef(false);
  const sessionBaseUpdatedAtRef = useRef(0);
  const localUpdatedAtRef = useRef(0);
  const initialAnchorSigRef = useRef<string | null>(null);
  const handledRemoteRef = useRef<BookStateRecord | null>(null);
  const settledChapterRef = useRef<number | null>(null);
  const chapterFlushPendingRef = useRef(false);
  const pendingJumpChapter = useRef<number | null>(null);
  bookmarksRef.current = bookmarks;
  return {
    location,
    setLocation,
    locationRef,
    anchorCaptureRef,
    bookmarks,
    setBookmarks,
    saveTimerRef,
    stateWriteRef,
    bookmarksRef,
    bookmarkTombstonesRef,
    unsavedPosition,
    sessionBaseUpdatedAtRef,
    localUpdatedAtRef,
    initialAnchorSigRef,
    handledRemoteRef,
    settledChapterRef,
    chapterFlushPendingRef,
    pendingJumpChapter,
  };
}

export type ReaderProgressState = ReturnType<typeof useReaderProgressState>;

export function useReaderOverlayState(book: BookMetadata | null) {
  const [showDrawer, setShowDrawer] = useState(false);
  const [showNavigation, setShowNavigation] = useState(false);
  const [bookmarkRemoval, setBookmarkRemoval] = useState<{
    id: string;
    label: string;
    pathHash: string;
  } | null>(null);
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
  return {
    showDrawer,
    setShowDrawer,
    showNavigation,
    setShowNavigation,
    bookmarkRemoval,
    setBookmarkRemoval,
    showSearch,
    setShowSearch,
    showJump,
    setShowJump,
    showInfo,
    setShowInfo,
    activeFootnote,
    setActiveFootnote,
    searchState,
    setSearchState,
  };
}

export type ReaderOverlayState = ReturnType<typeof useReaderOverlayState>;

export function readerModeState(
  book: BookMetadata | null,
  documentLayout: DocumentLayout,
  settings: ReaderPreferences['settings']
) {
  const isPlainText = book?.format === 'txt';
  const fixedPages = !!book && isFixedPageFormat(book.format);
  const sheet = settings.askDocumentLayout && documentLayout === 'sheet';
  const reflowControls = !fixedPages && !sheet;
  const readingMode = getReadingMode(book, sheet, settings.readingMode);
  const noSections = hasNoSections(book);
  const hasToc = hasChapterToc(book, fixedPages, noSections);
  return { isPlainText, fixedPages, sheet, reflowControls, readingMode, noSections, hasToc };
}

export type ReaderModeState = ReturnType<typeof readerModeState>;
