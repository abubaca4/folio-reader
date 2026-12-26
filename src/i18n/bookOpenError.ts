import { BookParseError, getUnsupportedFormat } from '@/parsers/import/bookParseError';
import type { t as translate } from './index';

interface BookOpenErrorOptions {
  fallback?: (error: unknown, t: typeof translate) => string | null | undefined;
  showAbortError?: boolean;
}

/** A fallback can return null to stay silent or undefined to use the generic message. */
export function showBookOpenError(
  error: unknown,
  t: typeof translate,
  display: (message: string) => void,
  { fallback, showAbortError }: BookOpenErrorOptions = {}
): boolean {
  if (!showAbortError && error instanceof DOMException && error.name === 'AbortError') return false;
  const format = getUnsupportedFormat(error);
  const message = format ? t('library.unsupportedBookFormat', { format }) : fallback?.(error, t);
  if (message === null) return false;
  display(
    message ??
      t('library.parseError', { message: error instanceof Error ? error.message : String(error) })
  );
  return true;
}

export function formatReaderBookOpenFallback(error: unknown, t: typeof translate) {
  return error instanceof BookParseError
    ? t('library.unreadableBook', { name: error.fileName })
    : String(error);
}
