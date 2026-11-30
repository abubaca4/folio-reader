export type AppRoute =
  | { name: 'library' }
  | { name: 'reader'; pathHash?: string }
  | { name: 'settings' };

export function parseHashRoute(hash: string): AppRoute {
  const cleaned = hash.replace(/^#\/?/, '').trim();
  if (!cleaned || cleaned === 'library') {
    return { name: 'library' };
  }
  if (cleaned === 'settings') {
    return { name: 'settings' };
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
      return '#/library';
    case 'settings':
      return '#/settings';
    case 'reader':
      return route.pathHash ? `#/reader/${encodeURIComponent(route.pathHash)}` : '#/reader';
  }
}

export function navigateTo(route: AppRoute): void {
  const target = formatHashRoute(route);
  if (typeof window !== 'undefined' && window.location.hash !== target) {
    window.location.hash = target;
  }
}
