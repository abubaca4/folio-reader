import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import type { AppRoute } from '@/router/hashRouter';

export function isStandaloneDisplayMode(): boolean {
  if (typeof window === 'undefined') return false;
  return (
    Boolean(window.matchMedia?.('(display-mode: standalone)').matches) ||
    Boolean((navigator as { standalone?: boolean }).standalone)
  );
}

export function useReaderFullscreen() {
  const [isReaderFullscreen, setIsReaderFullscreen] = useState(false);
  const handleFullscreenChange = useCallback((nextFullscreen: boolean) => {
    setIsReaderFullscreen(nextFullscreen);
    if (typeof document === 'undefined') return;
    if (nextFullscreen) {
      if (
        !isStandaloneDisplayMode() &&
        !document.fullscreenElement &&
        typeof document.documentElement?.requestFullscreen === 'function'
      ) {
        try {
          void Promise.resolve(document.documentElement.requestFullscreen()).catch(() => {});
        } catch {
          // Ignore fullscreen request errors on unsupported hosts.
        }
      }
    } else if (document.fullscreenElement && typeof document.exitFullscreen === 'function') {
      try {
        void Promise.resolve(document.exitFullscreen()).catch(() => {});
      } catch {
        // Ignore fullscreen exit errors.
      }
    }
  }, []);
  return { isReaderFullscreen, setIsReaderFullscreen, handleFullscreenChange };
}

export function useFullscreenTracking(
  routeName: AppRoute['name'],
  setIsReaderFullscreen: (fullscreen: boolean) => void
) {
  const routeRef = useRef(routeName);
  routeRef.current = routeName;
  useEffect(() => {
    if (typeof document === 'undefined') return;
    const onFullscreenChange = () => {
      if (document.fullscreenElement) {
        if (routeRef.current === 'reader') {
          setIsReaderFullscreen(true);
        }
      } else {
        setIsReaderFullscreen(false);
      }
    };
    document.addEventListener('fullscreenchange', onFullscreenChange);
    return () => document.removeEventListener('fullscreenchange', onFullscreenChange);
  }, [setIsReaderFullscreen]);
}

export function useReaderChrome(isReaderRoute: boolean) {
  const [isMobileCollapsible, setIsMobileCollapsible] = useState(false);
  const [isDocumentScroll, setIsDocumentScroll] = useState(false);
  const appShellRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!isReaderRoute) {
      setIsMobileCollapsible(false);
      setIsDocumentScroll(false);
      const shell = appShellRef.current;
      if (shell) {
        shell.classList.remove('mobile-chrome-hidden');
        shell.style.removeProperty('--doc-chrome-h');
        shell.style.removeProperty('--doc-bottom-h');
        shell.style.removeProperty('--mobile-bottom-h');
        shell.style.removeProperty('--mobile-bottom-offset');
      }
    }
  }, [isReaderRoute]);
  return {
    appShellRef,
    isMobileCollapsible,
    setIsMobileCollapsible,
    isDocumentScroll,
    setIsDocumentScroll,
  };
}
