export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function escapeAttr(value: string): string {
  return escapeHtml(value);
}

/**
 * Resolves a POSIX relative reference against a base file/directory path inside an archive.
 */
export function resolvePosixPath(
  baseFileOrDir: string,
  relativeRef: string,
  isBaseFile = true
): string {
  const cleanRef = relativeRef.split('#')[0]?.split('?')[0] ?? '';
  if (!cleanRef) return '';
  if (cleanRef.startsWith('/')) {
    return cleanRef.replace(/^\/+/, '');
  }
  const baseSegments = baseFileOrDir.split('/').filter(Boolean);
  if (isBaseFile && baseSegments.length > 0) {
    baseSegments.pop();
  }
  for (const part of cleanRef.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') {
      baseSegments.pop();
    } else {
      baseSegments.push(part);
    }
  }
  return baseSegments.join('/');
}
