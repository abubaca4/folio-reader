import { getBookMetadata, listBooks } from '@/storage';
import { getCloudSyncEngine } from '@/sync';
import { rememberStandaloneBook } from '@/pwa/standaloneReading';
import { readReaderEdition } from '@/reader/session/readReaderEdition';
import type { useReaderRefresh } from '@/reader/session/useReaderRefresh';
import type { DocumentLayout } from '@/reader/session/documentLayout';
import { chooseDocumentLayoutForOpen } from '../documentLayout/chooseDocumentLayout';

type ReaderOpen = ReturnType<typeof useReaderRefresh>;
type OpenedReaderEdition = NonNullable<Awaited<ReturnType<typeof readReaderEdition>>>;

export async function openReaderBook({
  pathHash,
  active,
  route,
  signal,
  refreshForOpen,
  recordBookOpen,
  onMissing,
  onOpen,
  onError,
}: Pick<ReaderOpen, 'refreshForOpen' | 'recordBookOpen'> & {
  pathHash: string | undefined;
  active: () => boolean;
  route: string;
  signal: AbortSignal;
  onMissing: () => void;
  onOpen: (edition: OpenedReaderEdition, layout: DocumentLayout) => number;
  onError: (error: unknown) => void;
}) {
  try {
    const requested = pathHash
      ? await getBookMetadata(pathHash)
      : (await listBooks()).find((book) => !book.cachedWithoutReading);
    if (!active()) return;
    if (!requested) {
      onMissing();
      return;
    }

    const refreshed = await refreshForOpen(requested, active);
    const opened = await readReaderEdition(refreshed.metadata, active);
    if (!opened || !active()) return;
    const { metadata, savedState } = opened;
    const layout = await chooseDocumentLayoutForOpen(metadata, route, signal);
    if (!layout || !active()) return;
    const baseUpdatedAt = onOpen(opened, layout);
    if (window.location.hash === route) rememberStandaloneBook(metadata.pathHash);
    await recordBookOpen(metadata.pathHash, savedState);

    void getCloudSyncEngine()?.pullOpenedBookState(metadata, baseUpdatedAt);
    void refreshed.checkSource?.(metadata);
  } catch (error) {
    if (active()) onError(error);
  }
}
