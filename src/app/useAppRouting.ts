import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type Dispatch,
  type StateUpdater,
} from 'preact/hooks';
import {
  type AppRoute,
  type AppViewRoute,
  isBareAppHash,
  parseHashRoute,
  resolveHashChangeRoute,
  setScrollRestorationForRoute,
} from '@/router/hashRouter';
import { listBooks } from '@/storage';
import { rememberStandaloneBook } from '@/pwa/standaloneReading';

export function useCachedBook(routeName: AppRoute['name']) {
  const [hasCachedBook, setHasCachedBook] = useState(false);
  useEffect(() => {
    let active = true;
    void listBooks()
      .then((books) => {
        if (active) setHasCachedBook(books.some((book) => !book.cachedWithoutReading));
      })
      .catch(() => {
        if (active) setHasCachedBook(false);
      });
    return () => {
      active = false;
    };
  }, [routeName]);
  return [hasCachedBook, setHasCachedBook] as const;
}

export function useAppRouting(
  route: AppViewRoute,
  setRoute: Dispatch<StateUpdater<AppViewRoute>>,
  handleFullscreenChange: (fullscreen: boolean) => void
) {
  const initialRoute = useRef(true);
  useLayoutEffect(() => {
    // The library can render provisionally while a bare launch checks its saved book.
    const provisionalLibrary = initialRoute.current && isBareAppHash(window.location.hash);
    const startupResume = !initialRoute.current && route.name === 'reader' && route.automaticResume;
    initialRoute.current = false;
    if (!provisionalLibrary && !startupResume) rememberStandaloneBook();
  }, [route]);

  useLayoutEffect(() => {
    const syncScrollRestoration = () =>
      setScrollRestorationForRoute(parseHashRoute(window.location.hash));
    const onHashChange = () => {
      const nextRoute = parseHashRoute(window.location.hash);
      setScrollRestorationForRoute(nextRoute);
      setRoute((current) => resolveHashChangeRoute(current, nextRoute));
      if (nextRoute.name !== 'reader') {
        handleFullscreenChange(false);
      }
    };
    syncScrollRestoration();
    window.addEventListener('popstate', syncScrollRestoration);
    window.addEventListener('hashchange', onHashChange);
    return () => {
      window.removeEventListener('popstate', syncScrollRestoration);
      window.removeEventListener('hashchange', onHashChange);
    };
  }, [setRoute, handleFullscreenChange]);
}
