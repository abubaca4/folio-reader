import { useRef, useState } from 'preact/hooks';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { BookContextMenu } from '@/components/library/BookContextMenu';
import { type UnifiedHistoryItem } from '@/components/library/recentHistory';
import { BookPropertiesModal } from '@/components/reader/dialogs/BookPropertiesModal';
import { useI18n } from '@/i18n';
import { CacheManager, formatCloudError } from '@/storage';
import type { BookMetadata } from '@/types/book';
import type { LibraryOpen } from '../opening/useLibraryOpenIntent';
import type { useOpenHistoryBook } from '../opening/useOpenHistoryBook';
import { isLocalOriginItem } from '../opening/librarySources';
import type { useLibraryData } from '../recent/useLibraryData';
import { evictHistoryCopies, removeHistoryCopies } from '../recent/removeHistoryCopies';

type BookRemoval = { item: UnifiedHistoryItem; action: 'cache' | 'history' };

export function useLibraryBookPanels(
  data: ReturnType<typeof useLibraryData>,
  cachedPath: string | null,
  open: LibraryOpen,
  historyOpening: ReturnType<typeof useOpenHistoryBook>
) {
  const { t } = useI18n();
  const { books, historyItems, refreshLibrary } = data;
  const { beginOpen, setErrorMsg } = open;
  const { openUncachedHistoryItem, handleTogglePinHistoryItem } = historyOpening;
  const [contextItem, setContextItem] = useState<UnifiedHistoryItem | null>(null);
  const [bookRemoval, setBookRemoval] = useState<BookRemoval | null>(null);
  const bookRemovalInProgress = useRef(false);
  const [propertiesKey, setPropertiesKey] = useState<string | null>(null);
  const propertiesItem = propertiesKey
    ? historyItems.find((item) => item.key === propertiesKey)
    : undefined;
  const [cachedPropertiesHash, setCachedPropertiesHash] = useState<string | null>(null);
  const cachedProperties = books.find((book) => book.pathHash === cachedPropertiesHash);

  const confirmRemoval = async (removal: BookRemoval) => {
    if (bookRemovalInProgress.current) return;
    bookRemovalInProgress.current = true;
    setBookRemoval(null);
    try {
      if (removal.action === 'history') {
        await removeHistoryCopies(removal.item, historyItems);
        await refreshLibrary();
      } else if (removal.item.localBook) {
        await evictHistoryCopies(removal.item);
        await refreshLibrary();
      }
    } catch (error) {
      setErrorMsg(formatCloudError(error, t));
      await refreshLibrary();
    } finally {
      bookRemovalInProgress.current = false;
    }
  };

  const panels = (
    <>
      {contextItem && (
        <BookContextMenu
          title={contextItem.title}
          author={contextItem.author}
          isCached={contextItem.isCached}
          isPinned={contextItem.isPinned}
          onTogglePin={() => void handleTogglePinHistoryItem(contextItem)}
          onDownloadCache={
            !contextItem.isCached && !isLocalOriginItem(contextItem) && !!contextItem.relativePath
              ? () => void openUncachedHistoryItem(beginOpen(), contextItem, false, true)
              : undefined
          }
          onBookProperties={() =>
            cachedPath === null
              ? setPropertiesKey(contextItem.key)
              : setCachedPropertiesHash(contextItem.key)
          }
          onRemoveFromCache={() => setBookRemoval({ item: contextItem, action: 'cache' })}
          onRemoveFromHistory={
            cachedPath === null
              ? () => setBookRemoval({ item: contextItem, action: 'history' })
              : undefined
          }
          onClose={() => setContextItem(null)}
        />
      )}
      {bookRemoval && (
        <RemoveBookDialog
          removal={bookRemoval}
          onConfirm={() => confirmRemoval(bookRemoval)}
          onCancel={() => setBookRemoval(null)}
        />
      )}
      <LibraryBookProperties
        propertiesItem={propertiesItem}
        cachedProperties={cachedProperties}
        refreshLibrary={refreshLibrary}
        handleTogglePinHistoryItem={handleTogglePinHistoryItem}
        closeProperties={() => setPropertiesKey(null)}
        closeCachedProperties={() => setCachedPropertiesHash(null)}
      />
    </>
  );
  return { panels, setContextItem };
}

function RemoveBookDialog({
  removal: bookRemoval,
  onConfirm,
  onCancel,
}: {
  removal: BookRemoval;
  onConfirm: () => Promise<void>;
  onCancel: () => void;
}) {
  const { t } = useI18n();
  return (
    <ConfirmDialog
      title={t(
        bookRemoval.action === 'cache' ? 'library.removeFromCache' : 'library.removeFromHistory'
      )}
      message={[
        t(
          bookRemoval.action === 'cache' ? 'library.removeCacheBody' : 'library.removeHistoryBody',
          { title: bookRemoval.item.title }
        ),
        (bookRemoval.item.copies?.length ?? 1) > 1
          ? t('library.removeGroupedCopies', { count: bookRemoval.item.copies!.length })
          : '',
      ]
        .filter(Boolean)
        .join(' ')}
      confirmLabel={t(
        bookRemoval.action === 'cache' ? 'library.removeFromCache' : 'library.removeFromHistory'
      )}
      cancelLabel={t('common.cancel')}
      confirmDanger
      onCancel={onCancel}
      onConfirm={onConfirm}
    />
  );
}

function LibraryBookProperties({
  propertiesItem,
  cachedProperties,
  refreshLibrary,
  handleTogglePinHistoryItem,
  closeProperties,
  closeCachedProperties,
}: {
  propertiesItem: UnifiedHistoryItem | undefined;
  cachedProperties: BookMetadata | undefined;
  refreshLibrary: () => Promise<void>;
  handleTogglePinHistoryItem: (item: UnifiedHistoryItem) => Promise<void>;
  closeProperties: () => void;
  closeCachedProperties: () => void;
}) {
  return (
    <>
      {propertiesItem && (
        <BookPropertiesModal
          book={
            propertiesItem.localBook
              ? { ...propertiesItem.localBook, isPinned: propertiesItem.isPinned }
              : {
                  pathHash: propertiesItem.key,
                  relativePath:
                    propertiesItem.sourceUri ??
                    propertiesItem.relativePath ??
                    propertiesItem.fileName,
                  archiveInnerPath: propertiesItem.archiveInnerPath,
                  title: propertiesItem.title,
                  authors: propertiesItem.author ? [propertiesItem.author] : [],
                  format: propertiesItem.format,
                  fileSize: propertiesItem.fileSize,
                  syncBookId: propertiesItem.bookId,
                  cached: false,
                }
          }
          onEncodingChange={() => void refreshLibrary()}
          onTogglePin={() => {
            if (!propertiesItem.localBook) closeProperties();
            void handleTogglePinHistoryItem(propertiesItem);
          }}
          onClose={closeProperties}
        />
      )}

      {cachedProperties && (
        <BookPropertiesModal
          book={cachedProperties}
          onEncodingChange={() => void refreshLibrary()}
          onTogglePin={() =>
            void new CacheManager()
              .setPinned(cachedProperties.pathHash, !cachedProperties.isPinned)
              .then(refreshLibrary)
          }
          onClose={closeCachedProperties}
        />
      )}
    </>
  );
}
