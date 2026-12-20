export function normalizeArchiveSlashes(path: string): string {
  return path.replace(/\\/g, '/');
}

export function stripArchiveRoot(path: string): string {
  return path.replace(/^\/+/, '');
}

export function decodeArchivePath(path: string): string {
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
}

/**
 * Resolves a POSIX relative reference against a base file path inside an archive.
 */
export function resolvePosixPath(baseFilePath: string, relativeRef: string): string {
  const cleanRef = relativeRef.split('#')[0]?.split('?')[0] ?? '';
  if (!cleanRef) return '';
  if (cleanRef.startsWith('/')) {
    return stripArchiveRoot(cleanRef);
  }
  const baseSegments = baseFilePath.split('/').filter(Boolean);
  baseSegments.pop();
  return normalizeRelativeSegments(cleanRef, baseSegments);
}

export function normalizeRelativeSegments(path: string, baseSegments: string[] = []): string {
  for (const part of path.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') {
      baseSegments.pop();
    } else {
      baseSegments.push(part);
    }
  }
  return baseSegments.join('/');
}
