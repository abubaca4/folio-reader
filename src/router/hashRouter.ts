export type AppRoute =
  | { name: 'library'; cloudSourceId?: string; cloudPath?: string; cachedPath?: string }
  | { name: 'reader'; pathHash?: string }
  | { name: 'settings' };

export type AppViewRoute = AppRoute & { automaticResume?: boolean };

export function getInitialAppRoute(): AppViewRoute {
  if (typeof window === 'undefined') return { name: 'library' };
  const route = parseHashRoute(window.location.hash);
  if (route.name !== 'reader') return route;
  const navigation = window.performance?.getEntriesByType?.('navigation')[0] as
    | PerformanceNavigationTiming
    | undefined;
  const automaticResume = navigation?.type === 'reload' || navigation?.type === 'back_forward';
  return { ...route, automaticResume };
}

export function resolveHashChangeRoute(current: AppViewRoute, next: AppRoute): AppViewRoute {
  return current.name === 'reader' && next.name === 'reader' && current.pathHash === next.pathHash
    ? current
    : next;
}

export function parseCloudHashRoute(hash: string): { sourceId: string; path: string } | null {
  const cleaned = hash.replace(/^#\/?/, '').trim();
  if (!cleaned.startsWith('cloud/')) {
    return null;
  }
  const qIdx = cleaned.indexOf('?');
  const routePart = qIdx >= 0 ? cleaned.slice(0, qIdx) : cleaned;
  const queryPart = qIdx >= 0 ? cleaned.slice(qIdx + 1) : '';
  const rawSourceId = routePart.slice('cloud/'.length);
  let sourceId = '';
  try {
    sourceId = decodeURIComponent(rawSourceId).trim();
  } catch {
    sourceId = rawSourceId.trim();
  }
  if (!sourceId) return null;
  const params = new URLSearchParams(queryPart);
  const rawPath = (params.get('path') ?? '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  return { sourceId, path: rawPath };
}

export function formatCloudHashRoute(sourceId: string, cloudPath = ''): string {
  const normPath = cloudPath.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  const base = `#/cloud/${encodeURIComponent(sourceId)}`;
  return normPath ? `${base}?path=${encodeURIComponent(normPath)}` : base;
}

export function parseHashRoute(hash: string): AppRoute {
  const cleaned = hash.replace(/^#\/?/, '').trim();
  if (!cleaned || cleaned === 'library') {
    return { name: 'library' };
  }
  const cloud = parseCloudHashRoute(hash);
  if (cloud) {
    return {
      name: 'library',
      cloudSourceId: cloud.sourceId,
      cloudPath: cloud.path,
    };
  }
  if (cleaned === 'settings') {
    return { name: 'settings' };
  }
  if (cleaned === 'library/cache' || cleaned.startsWith('library/cache?')) {
    const params = new URLSearchParams(cleaned.slice('library/cache'.length));
    return {
      name: 'library',
      cachedPath: (params.get('path') ?? '').split('/').filter(Boolean).join('/'),
    };
  }
  if (cleaned === 'reader') {
    return { name: 'reader' };
  }
  if (cleaned.startsWith('reader/')) {
    const pathHash = decodeURIComponent(cleaned.slice('reader/'.length));
    return { name: 'reader', pathHash: pathHash || undefined };
  }
  return { name: 'library' };
}

export function formatHashRoute(route: AppRoute): string {
  switch (route.name) {
    case 'library':
      if (route.cloudSourceId)
        return formatCloudHashRoute(route.cloudSourceId, route.cloudPath ?? '');
      if (route.cachedPath !== undefined) {
        return route.cachedPath
          ? '#/library/cache?path=' + encodeURIComponent(route.cachedPath)
          : '#/library/cache';
      }
      return '#/library';
    case 'settings':
      return '#/settings';
    case 'reader':
      return route.pathHash ? `#/reader/${encodeURIComponent(route.pathHash)}` : '#/reader';
  }
}

export function getAppRouteHash(hash: unknown): string | undefined {
  if (typeof hash !== 'string' || !hash.startsWith('#')) return;
  const cleaned = hash.replace(/^#\/?/, '').trim();
  if (cleaned === 'library' || cleaned === 'settings' || parseCloudHashRoute(hash)) return hash;
  if (cleaned === 'library/cache' || cleaned.startsWith('library/cache?')) return hash;
  if (cleaned === 'reader' || cleaned.startsWith('reader/')) {
    try {
      if (parseHashRoute(hash).name === 'reader') return hash;
    } catch {
      // Malformed URI escapes are not an app route.
    }
  }
}

// The browser stores this mode on each session history entry. Reader entries
// restore a text anchor, while the library and settings keep native Back scroll.
export function setScrollRestorationForRoute(route: AppRoute): void {
  if (typeof window === 'undefined' || !('scrollRestoration' in window.history)) return;
  const mode = route.name === 'reader' ? 'manual' : 'auto';
  if (window.history.scrollRestoration !== mode) window.history.scrollRestoration = mode;
}

export function navigateTo(route: AppRoute): void {
  const target = formatHashRoute(route);
  if (typeof window !== 'undefined' && window.location.hash !== target) {
    const origin =
      route.name === 'reader'
        ? parseHashRoute(getAppRouteHash(window.location.hash) ?? '')
        : undefined;
    window.location.hash = target;
    if (window.location.hash === target) {
      setScrollRestorationForRoute(route);
      if (origin?.name === 'library') {
        window.history.replaceState({ folioReaderOrigin: formatHashRoute(origin) }, '', target);
      }
    }
  }
}

export function cancelReaderNavigation(): void {
  const hash = getAppRouteHash(window.history.state?.folioReaderOrigin);
  const origin = hash && parseHashRoute(hash);
  const library = origin && origin.name === 'library' ? origin : { name: 'library' as const };
  window.history.replaceState(null, '', formatHashRoute(library));
  setScrollRestorationForRoute(library);
  window.dispatchEvent(new HashChangeEvent('hashchange'));
}

export function replaceStartupReaderUrl(route: Extract<AppRoute, { name: 'reader' }>): void {
  const targetHash = formatHashRoute(route);
  try {
    window.history.replaceState?.(null, '', targetHash);
  } catch {
    window.location.hash = targetHash;
  }
  if (window.location.hash === targetHash) setScrollRestorationForRoute(route);
}

export async function resolveStartupRoute(
  hash: string,
  getLastOpenedPathHash: () => Promise<string | undefined>
): Promise<AppRoute> {
  const cleaned = hash.replace(/^#\/?/, '').trim();
  if (cleaned) {
    return parseHashRoute(hash);
  }
  try {
    const lastPathHash = await getLastOpenedPathHash();
    if (lastPathHash) {
      return { name: 'reader', pathHash: lastPathHash };
    }
  } catch {
    // Ignore storage read errors on startup; fall back to library.
  }
  return { name: 'library' };
}
