import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import {
  formatCloudHashRoute,
  navigateTo,
  parseCloudHashRoute,
  parseHashRoute,
} from '@/router/hashRouter';
import { getConnectionStore, useCloudConnections } from '@/storage';
import type { LibraryOpen } from '../opening/useLibraryOpenIntent';

function readCachedPath(): string | null {
  if (typeof window === 'undefined' || !window.location.hash.startsWith('#/library/cache'))
    return null;
  const route = parseHashRoute(window.location.hash);
  return route.name === 'library' ? (route.cachedPath ?? null) : null;
}

const libraryScrollPositions = new Map<string | null, number>();
export function rememberLibraryScroll(path: string | null) {
  libraryScrollPositions.delete(path);
  libraryScrollPositions.set(path, window.scrollY);
  if (libraryScrollPositions.size > 32)
    libraryScrollPositions.delete(libraryScrollPositions.keys().next().value!);
}

export function useLibraryRoute(
  booksLoaded: boolean,
  {
    cancelOpen,
    cancelOpenIfRouteChanged,
    abortOpen,
  }: Pick<LibraryOpen, 'cancelOpen' | 'cancelOpenIfRouteChanged' | 'abortOpen'>,
  onCloudExitChange?: (exit: (() => void) | null) => void
) {
  const [connState] = useCloudConnections();
  const [cachedPath, setCachedPath] = useState(readCachedPath);
  const lastRestoredPath = useRef<string | null | undefined>(undefined);
  const restoreLibraryScroll = useCallback(() => {
    if (lastRestoredPath.current === cachedPath) return;
    lastRestoredPath.current = cachedPath;
    const offset = libraryScrollPositions.get(cachedPath);
    if (offset !== undefined) window.scrollTo(0, offset);
  }, [cachedPath]);
  useEffect(() => {
    if (cachedPath === null && booksLoaded) restoreLibraryScroll();
  }, [cachedPath, booksLoaded, restoreLibraryScroll]);
  const [activeCloudSourceId, setActiveCloudSourceId] = useState<string | null>(() => {
    if (typeof window === 'undefined') return null;
    const parsed = parseCloudHashRoute(window.location.hash);
    return parsed?.sourceId ?? null;
  });
  const [cloudLookupHint, setCloudLookupHint] = useState<string | null>(null);
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const syncCloudFromHash = () => {
      cancelOpenIfRouteChanged();
      setCachedPath(readCachedPath());
      const parsed = parseCloudHashRoute(window.location.hash);
      if (parsed) {
        setActiveCloudSourceId(parsed.sourceId);
      } else {
        setActiveCloudSourceId(null);
      }
    };
    window.addEventListener('popstate', syncCloudFromHash);
    window.addEventListener('hashchange', syncCloudFromHash);
    return () => {
      abortOpen();
      window.removeEventListener('popstate', syncCloudFromHash);
      window.removeEventListener('hashchange', syncCloudFromHash);
    };
  }, [cancelOpenIfRouteChanged, abortOpen]);

  const openCloudBrowserForSource = useCallback(
    (sourceId: string, cloudPath = '') => {
      cancelOpen();
      pushCloudLocation(sourceId, cloudPath);
      setActiveCloudSourceId(sourceId);
    },
    [cancelOpen]
  );

  const closeCloudBrowser = useCallback(() => {
    cancelOpen();
    setActiveCloudSourceId(null);
    setCachedPath(null);
    setCloudLookupHint(null);
    pushRecentLocation();
  }, [cancelOpen]);

  const navigateCachedLibrary = (path: string | null) => {
    if (path === cachedPath) return;
    rememberLibraryScroll(cachedPath);
    cancelOpen();
    navigateTo({ name: 'library', cachedPath: path ?? undefined });
    setCachedPath(path);
  };
  const activeCloudProvider = useMemo(
    () =>
      activeCloudSourceId
        ? (getConnectionStore().getBookSourceProvider(activeCloudSourceId) ?? null)
        : null,
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- Registry changes invalidate the cached provider even for the same ID.
    [activeCloudSourceId, connState]
  );
  const canExitCloud = activeCloudProvider !== null;
  useLayoutEffect(() => {
    if (!canExitCloud || !onCloudExitChange) return;
    onCloudExitChange(closeCloudBrowser);
    return () => onCloudExitChange(null);
  }, [canExitCloud, closeCloudBrowser, onCloudExitChange]);
  return {
    activeCloudProvider,
    activeCloudSourceId,
    cachedPath,
    closeCloudBrowser,
    cloudLookupHint,
    connState,
    navigateCachedLibrary,
    openCloudBrowserForSource,
    restoreLibraryScroll,
    setCloudLookupHint,
  };
}

function pushCloudLocation(sourceId: string, cloudPath: string) {
  if (typeof window !== 'undefined' && typeof window.history?.pushState === 'function') {
    const targetHash = formatCloudHashRoute(sourceId, cloudPath);
    if (window.location.hash !== targetHash) {
      const prevState =
        window.history.state && typeof window.history.state === 'object'
          ? (window.history.state as Record<string, unknown>)
          : {};
      window.history.pushState(
        { ...prevState, folioCloudSourceId: sourceId, folioCloudPath: cloudPath },
        '',
        targetHash
      );
    }
  }
}

function pushRecentLocation() {
  if (typeof window !== 'undefined' && typeof window.history?.pushState === 'function') {
    if (parseCloudHashRoute(window.location.hash)) {
      const prevState =
        window.history.state && typeof window.history.state === 'object'
          ? (window.history.state as Record<string, unknown>)
          : {};
      window.history.pushState({ ...prevState, folioCloudSourceId: null }, '', '#/library');
    }
  }
}
