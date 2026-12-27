import {
  recallDocumentLayout,
  rememberDocumentLayout,
  supportsDocumentLayout,
  type DocumentLayout,
} from '@/reader/session/documentLayout';
import type { BookMetadata } from '@/types/book';
import { cancelReaderNavigation } from '@/router/hashRouter';
import { loadDeviceSettings } from '@/storage';

export async function chooseDocumentLayoutForOpen(
  book: BookMetadata,
  route: string,
  signal: AbortSignal
): Promise<DocumentLayout | undefined> {
  if (!supportsDocumentLayout(book.format) || !loadDeviceSettings().askDocumentLayout)
    return 'book';
  const saved = recallDocumentLayout(book);
  if (saved) return saved;
  const selected = await editDocumentLayout(book, 'book', signal, false);
  if (signal.aborted || window.location.hash !== route) return;
  if (!selected) cancelReaderNavigation();
  return selected;
}

export async function editDocumentLayout(
  book: BookMetadata,
  initial: DocumentLayout,
  signal: AbortSignal,
  editing = true
) {
  const { promptDocumentLayout } = await import('./DocumentLayoutDialog');
  const selected = await promptDocumentLayout({ name: book.title, initial, editing }, signal);
  if (!selected || signal.aborted) return;
  rememberDocumentLayout(book, selected);
  return selected;
}
