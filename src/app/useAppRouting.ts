import {
  useEffect,
  useLayoutEffect,
  useState,
  type Dispatch,
  type StateUpdater,
} from 'preact/hooks';
import {
  type AppRoute,
  type AppViewRoute,
  parseHashRoute,
  resolveHashChangeRoute,
  setScrollRestorationForRoute,
} from '@/router/hashRouter';
import { listBooks } from '@/storage';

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
  setRoute: Dispatch<StateUpdater<AppViewRoute>>,
  handleFullscreenChange: (fullscreen: boolean) => void
) {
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
