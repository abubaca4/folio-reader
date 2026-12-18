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

/**
 * Extracts charset/encoding from XML prolog bytes, defaulting to utf-8.
 */
export function detectXmlEncoding(headBytes: Uint8Array): string {
  const limit = Math.min(headBytes.byteLength, 512);
  let ascii = '';
  for (let i = 0; i < limit; i++) {
    const b = headBytes[i] ?? 0;
    ascii += b >= 32 && b < 127 ? String.fromCharCode(b) : ' ';
  }
  // Check UTF-16 BOMs first.
  if (headBytes[0] === 0xff && headBytes[1] === 0xfe) return 'utf-16le';
  if (headBytes[0] === 0xfe && headBytes[1] === 0xff) return 'utf-16be';

  const match = ascii.match(/encoding\s*=\s*["']([^"']+)["']/i);
  if (match?.[1]) {
    return match[1].trim().toLowerCase();
  }
  return 'utf-8';
}
