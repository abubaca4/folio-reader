import { useEffect, useLayoutEffect, useRef } from 'preact/hooks';
import { parseHashRoute, setScrollRestorationForRoute } from './hashRouter';

interface OverlayEntry {
  id: string;
  depth: number;
  url: string;
  onBackClose: () => void;
}

const overlayStack: OverlayEntry[] = [];
const pendingPops: Array<{ depth: number; url: string }> = [];
let nextOverlaySeq = 0;
let listenerAttached = false;
let microtaskScheduled = false;

function getStateDepth(state: unknown): number {
  if (
    state &&
    typeof state === 'object' &&
    'folioOverlayDepth' in state &&
    typeof (state as { folioOverlayDepth?: unknown }).folioOverlayDepth === 'number'
  ) {
    return (state as { folioOverlayDepth: number }).folioOverlayDepth;
  }
  return 0;
}

function handlePopstate(event: PopStateEvent): void {
  const effectiveState =
    event.state !== null && event.state !== undefined
      ? event.state
      : typeof window !== 'undefined'
        ? window.history.state
        : null;
  const targetDepth = getStateDepth(effectiveState);
  const currentUrl = typeof window !== 'undefined' ? window.location.href : '';

  // Drop stale pending programmatic pops that already completed.
  while (pendingPops.length > 0 && pendingPops[pendingPops.length - 1]!.depth > targetDepth) {
    pendingPops.pop();
  }

  // Close topmost overlays whose pushed depth is above the restored history entry's depth
  // or whose URL no longer matches the current route.
  const toClose: OverlayEntry[] = [];
  for (let i = overlayStack.length - 1; i >= 0; i--) {
    const entry = overlayStack[i]!;
    if (entry.depth > targetDepth || entry.url !== currentUrl) {
      overlayStack.splice(i, 1);
      toClose.push(entry);
    }
  }

  for (const entry of toClose) {
    entry.onBackClose();
  }
}

function ensurePopstateListener(): void {
  if (listenerAttached || typeof window === 'undefined') return;
  window.addEventListener('popstate', handlePopstate);
  listenerAttached = true;
}

function schedulePendingPopFlush(): void {
  if (microtaskScheduled || typeof window === 'undefined') return;
  microtaskScheduled = true;
  queueMicrotask(() => {
    microtaskScheduled = false;
    if (pendingPops.length === 0) return;

    const currentUrl = window.location.href;
    const currentDepth = getStateDepth(window.history.state);
    const maxActiveDepth = overlayStack[overlayStack.length - 1]?.depth ?? 0;

    let stepsToPop = 0;
    while (pendingPops.length > 0) {
      const top = pendingPops[pendingPops.length - 1]!;
      if (
        top.url === currentUrl &&
        top.depth > maxActiveDepth &&
        top.depth === currentDepth - stepsToPop
      ) {
        pendingPops.pop();
        stepsToPop += 1;
      } else {
        pendingPops.pop();
      }
    }

    if (stepsToPop === 1) {
      window.history.back();
    } else if (stepsToPop > 1) {
      window.history.go(-stepsToPop);
    }
  });
}

export function pushOverlayHistoryEntry(onBackClose: () => void): string {
  const id = `folio-overlay-${++nextOverlaySeq}`;
  if (typeof window === 'undefined') {
    const depth = (overlayStack[overlayStack.length - 1]?.depth ?? 0) + 1;
    overlayStack.push({ id, depth, url: '', onBackClose });
    return id;
  }

  ensurePopstateListener();
  // Both the base entry restored by Back and the overlay entry need the same mode.
  const route = parseHashRoute(window.location.hash);
  setScrollRestorationForRoute(route);
  const currentUrl = window.location.href;
  const currentDepth = getStateDepth(window.history.state);
  const baseState =
    window.history.state && typeof window.history.state === 'object'
      ? { ...(window.history.state as Record<string, unknown>) }
      : {};

  // If an overlay was closed in the same synchronous commit and is immediately
  // replaced by another (e.g. Side Drawer -> Book Properties), reuse the top
  // history entry via replaceState instead of racing history.back() + pushState().
  const lastPending = pendingPops[pendingPops.length - 1];
  if (lastPending && lastPending.url === currentUrl && lastPending.depth === currentDepth) {
    pendingPops.pop();
    const depth = currentDepth;
    try {
      window.history.replaceState(
        { ...baseState, folioOverlayId: id, folioOverlayDepth: depth },
        '',
        currentUrl
      );
    } catch {
      // Ignore restricted history API errors.
    }
    overlayStack.push({ id, depth, url: currentUrl, onBackClose });
    return id;
  }

  const depth = Math.max(currentDepth, overlayStack[overlayStack.length - 1]?.depth ?? 0) + 1;
  try {
    window.history.pushState(
      { ...baseState, folioOverlayId: id, folioOverlayDepth: depth },
      '',
      currentUrl
    );
    setScrollRestorationForRoute(route);
  } catch {
    // Ignore restricted history API errors.
  }
  overlayStack.push({ id, depth, url: currentUrl, onBackClose });
  return id;
}

export function removeOverlayHistoryEntry(id: string): void {
  const idx = overlayStack.findIndex((entry) => entry.id === id);
  if (idx === -1) {
    // Already closed by browser Back (popstate).
    return;
  }

  const [entry] = overlayStack.splice(idx, 1);
  if (!entry || typeof window === 'undefined') return;

  // If the user navigated to a different route/hash while the overlay was open,
  // do not pop history as that would undo the route navigation.
  if (window.location.href !== entry.url) {
    return;
  }

  const currentDepth = getStateDepth(window.history.state);
  if (currentDepth >= entry.depth) {
    pendingPops.push({ depth: entry.depth, url: entry.url });
    schedulePendingPopFlush();
  }
}

export function getActiveOverlayCountForTests(): number {
  return overlayStack.length;
}

export function resetOverlayHistoryForTests(): void {
  overlayStack.length = 0;
  pendingPops.length = 0;
}

/**
 * Registers an open drawer, modal, or lightbox with the browser history stack so
 * Android/iOS Back navigation closes only the topmost overlay instead of leaving the page.
 */
export function useOverlayBackHandler(isOpen: boolean, onClose: () => void): void {
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useLayoutEffect(() => {
    if (!isOpen) return;
    const id = pushOverlayHistoryEntry(() => onCloseRef.current());
    return () => {
      removeOverlayHistoryEntry(id);
    };
  }, [isOpen]);
}

export function useDismissibleOverlay(onCancel: () => void): void {
  useOverlayBackHandler(true, onCancel);
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onCancel();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [onCancel]);
}
