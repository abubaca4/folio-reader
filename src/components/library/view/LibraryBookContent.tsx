import { useCallback } from 'preact/hooks';
import { lazyView } from '@/components/lazyView';
import { type UnifiedHistoryItem } from '@/components/library/recentHistory';
import { useI18n } from '@/i18n';
import { navigateTo } from '@/router/hashRouter';
import { CacheManager } from '@/storage';
import type { CloudFileEntry } from '@/storage/providers';
import type { BookMetadata } from '@/types/book';
import type { LibraryOpen } from '../opening/useLibraryOpenIntent';
import type { useCloudBookOpening } from '../opening/useCloudBookOpening';
import type { useOpenHistoryBook } from '../opening/useOpenHistoryBook';
import type { useLibraryData } from '../recent/useLibraryData';
import type { useRecentBatch } from '../recent/useRecentBatch';
import type { useRecentRowGestures } from '../recent/useRecentRowGestures';
import { RecentBooks } from '../recent/RecentBooks';
import { QuickSources } from './QuickSources';
import { rememberLibraryScroll, type useLibraryRoute } from './useLibraryRoute';
import { CachedBooksView } from '@/components/library/CachedBooksView';

const LazyCloudBrowserView = lazyView(
  () => import('@/components/library/CloudBrowserView').then((m) => m.CloudBrowserView),
  () => (
    <section class="card" role="status" style={{ padding: '1rem', opacity: 0.7 }}>
      Loading…
    </section>
  )
);

interface LibraryBookContentProps {
  route: ReturnType<typeof useLibraryRoute>;
  data: ReturnType<typeof useLibraryData>;
  open: LibraryOpen;
  openCloudEntry: ReturnType<typeof useCloudBookOpening>;
  historyOpening: ReturnType<typeof useOpenHistoryBook>;
  batch: ReturnType<typeof useRecentBatch>;
  rowGestures: ReturnType<typeof useRecentRowGestures>;
  onActions: (item: UnifiedHistoryItem) => void;
  onCloudSource: (sourceId: string) => void;
  onDevice: () => void;
}

export function LibraryBookContent({
  route,
  data,
  open,
  openCloudEntry,
  historyOpening,
  batch,
  rowGestures,
  onActions,
  onCloudSource,
  onDevice,
}: LibraryBookContentProps) {
  const { activeCloudProvider, cloudLookupHint, closeCloudBrowser, connState } = route;
  const { books, progressIndex, thumbRev, refreshLibrary } = data;
  const { beginOpen, cancelOpen, busyLabel, partialRefreshNonce } = open;
  const handleLibraryRefresh = useCallback(() => {
    void refreshLibrary();
  }, [refreshLibrary]);
  const handleOpenActiveCloudBook = (entry: CloudFileEntry) => {
    if (activeCloudProvider) {
      void openCloudEntry(beginOpen(), activeCloudProvider, entry);
    }
  };

  const handleCacheOrPinActiveCloudBook = (entry: CloudFileEntry, cachedMeta?: BookMetadata) => {
    const intent = beginOpen();
    if (cachedMeta) {
      void new CacheManager()
        .setPinned(cachedMeta.pathHash, !cachedMeta.isPinned)
        .then(refreshLibrary);
    } else if (activeCloudProvider) {
      void openCloudEntry(intent, activeCloudProvider, entry, {
        cacheOnly: true,
        pinAfterCache: false,
      });
    }
  };
  if (activeCloudProvider) {
    return (
      <LazyCloudBrowserView
        sourceProvider={activeCloudProvider}
        cachedBooks={books}
        progressIndex={progressIndex}
        busy={busyLabel !== null}
        partialRefreshNonce={partialRefreshNonce}
        lookupHint={cloudLookupHint}
        onBack={closeCloudBrowser}
        onDirectoryNavigate={cancelOpen}
        onLibraryRefresh={handleLibraryRefresh}
        onOpenCloudBook={handleOpenActiveCloudBook}
        onCacheOrPinCloudBook={handleCacheOrPinActiveCloudBook}
      />
    );
  }
  if (route.cachedPath !== null) {
    return (
      <CachedLibraryContent
        route={route}
        cachedPath={route.cachedPath}
        data={data}
        onActions={onActions}
      />
    );
  }
  return (
    <>
      <QuickSources
        connections={connState.connections}
        onCloudSource={onCloudSource}
        onDevice={onDevice}
      />
      <RecentBooks
        batch={batch}
        thumbRev={thumbRev}
        rowGestures={rowGestures}
        onOpen={(item) => void historyOpening.handleOpenHistoryItem(item)}
        onActions={onActions}
      />
    </>
  );
}

function CachedLibraryContent({
  route,
  cachedPath,
  data,
  onActions,
}: {
  route: LibraryBookContentProps['route'];
  cachedPath: string;
  data: LibraryBookContentProps['data'];
  onActions: LibraryBookContentProps['onActions'];
}) {
  const { t } = useI18n();
  const { navigateCachedLibrary, restoreLibraryScroll, connState } = route;
  const { books, booksLoaded } = data;
  return booksLoaded ? (
    <CachedBooksView
      books={books}
      connections={connState.connections}
      path={cachedPath}
      onNavigate={navigateCachedLibrary}
      onReady={restoreLibraryScroll}
      onOpen={(book) => {
        rememberLibraryScroll(cachedPath);
        navigateTo({ name: 'reader', pathHash: book.pathHash });
      }}
      onActions={(book) =>
        onActions({
          key: book.pathHash,
          title: book.title,
          author: book.authors[0],
          format: book.format,
          percent: 0,
          lastReadAt: book.lastOpenedAt,
          isCached: true,
          isPinned: book.isPinned,
          localBook: book,
          fileName: book.fileName,
        })
      }
    />
  ) : (
    <p role="status">{t('common.loading')}</p>
  );
}
