const STORAGE_KEY = 'folio-reader-standalone-book-v1';

export function isStandaloneDisplayMode(): boolean {
  if (typeof window === 'undefined') return false;
  return (
    Boolean(window.matchMedia?.('(display-mode: standalone)').matches) ||
    Boolean((navigator as { standalone?: boolean }).standalone)
  );
}

export function readStandaloneBook(): string | undefined {
  try {
    return window.localStorage.getItem(STORAGE_KEY) || undefined;
  } catch {
    return undefined;
  }
}

export function rememberStandaloneBook(pathHash?: string): void {
  if (!isStandaloneDisplayMode()) return;
  try {
    if (pathHash) window.localStorage.setItem(STORAGE_KEY, pathHash);
    else window.localStorage.removeItem(STORAGE_KEY);
  } catch {
    // Reading and navigation can continue without persistent storage.
  }
}
