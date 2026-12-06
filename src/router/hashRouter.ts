export type AppRoute =
  | { name: 'library'; cloudSourceId?: string; cloudPath?: string }
  | { name: 'reader'; pathHash?: string }
  | { name: 'settings' };

export function parseCloudHashRoute(
  hash: string
): { sourceId: string; path: string } | null {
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
      return route.cloudSourceId
        ? formatCloudHashRoute(route.cloudSourceId, route.cloudPath ?? '')
        : '#/library';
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
