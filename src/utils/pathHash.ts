import { getPlatform } from '@/platform';

/**
 * Normalizes a POSIX relative path (removes leading slashes, collapses duplicates).
 * Preserves `archive.zip::inner/book.fb2` virtual archive separators.
 */
export function normalizeRelativePath(rawPath: string): string {
  const parts = rawPath.split('::');
  const normalizedParts = parts.map((segment) =>
    segment
      .replace(/\\/g, '/')
      .replace(/^\/+/, '')
      .replace(/\/+/g, '/')
      .replace(/\/$/, '')
  );
  return normalizedParts.join('::');
}

/**
 * Computes deterministic SHA-256 lowercase hex pathHash from normalized relative path.
 * Never hashes file content so replaced book editions keep the same pathHash and progress.
 */
export async function computePathHash(relativePath: string): Promise<string> {
  const normalized = normalizeRelativePath(relativePath);
  return getPlatform().compute.sha256Hex(normalized);
}
