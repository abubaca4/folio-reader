import type { BookMetadata } from '@/types/book';

export type DocumentLayout = 'book' | 'sheet';

export function supportsDocumentLayout(format?: string): boolean {
  return format === 'doc' || format === 'docx' || format === 'rtf';
}

function editionKey(book: BookMetadata) {
  const identity =
    book.contentHash ?? book.providerHash ?? book.cacheGeneration ?? book.opfsKey ?? book.addedAt;
  return `folio-document-layout:${book.pathHash}:${book.format}:${identity}`;
}

const sessionChoices = new Map<string, DocumentLayout>();

export function recallDocumentLayout(book: BookMetadata): DocumentLayout | undefined {
  const key = editionKey(book);
  if (sessionChoices.has(key)) return sessionChoices.get(key);
  try {
    const saved = window.localStorage.getItem(key);
    if (saved === 'book' || saved === 'sheet') return saved;
  } catch {
    // The device may block access to local storage.
  }
}

export function rememberDocumentLayout(book: BookMetadata, layout: DocumentLayout) {
  const key = editionKey(book);
  try {
    window.localStorage.setItem(key, layout);
    sessionChoices.delete(key);
  } catch {
    sessionChoices.set(key, layout);
  }
}
