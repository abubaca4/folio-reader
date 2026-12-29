import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import { type UnifiedHistoryItem } from '@/components/library/recentHistory';
import { type DevTestBookItem } from '@/components/library/LibrarySideDrawer';
import {
  CacheManager,
  getConnectionStore,
  getPersistedProgressIndex,
  listBooks,
  listBookStates,
  type StorageBreakdown,
  subscribeCoverThumbnailsUpdated,
} from '@/storage';
import {
  getCloudSyncEngine,
  type ProgressIndexEntry,
  subscribeSyncEngineConfigured,
  subscribeSyncUpdated,
} from '@/sync';
import type { BookMetadata } from '@/types/book';
import { buildRecentHistory } from './buildRecentHistory';

export function useLibraryData() {
  const refreshSeqRef = useRef(0);
  const [books, setBooks] = useState<BookMetadata[]>([]);
  const [booksLoaded, setBooksLoaded] = useState(false);
  const [historyItems, setHistoryItems] = useState<UnifiedHistoryItem[]>([]);
  const [progressIndex, setProgressIndex] = useState<ProgressIndexEntry[]>([]);
  const [thumbRev, setThumbRev] = useState(0);
  const [storageBreakdown, setStorageBreakdown] = useState<StorageBreakdown | null>(null);

  useEffect(() => {
    return subscribeCoverThumbnailsUpdated(() => {
      setThumbRev((r) => r + 1);
    });
  }, []);
  const [devBooks, setDevBooks] = useState<DevTestBookItem[]>([]);

  const refreshLibrary = useCallback(async () => {
    const seq = ++refreshSeqRef.current;
    const cacheMgr = new CacheManager();
    const syncEngine = getCloudSyncEngine();
    const [cachedList, statesList, idxList] = await Promise.all([
      listBooks(),
      listBookStates(),
      syncEngine ? syncEngine.getCachedOrLoadProgressIndex() : getPersistedProgressIndex(),
    ]);
    if (seq !== refreshSeqRef.current) return;

    setBooks(cachedList);
    setBooksLoaded(true);
    setProgressIndex(idxList);

    const deduped = await buildRecentHistory(cachedList, statesList, idxList);
    if (seq !== refreshSeqRef.current) return;
    setHistoryItems(deduped);
    void cacheMgr
      .getStorageBreakdown()
      .then((breakdown) => {
        if (seq === refreshSeqRef.current) setStorageBreakdown(breakdown);
      })
      .catch(() => {
        /* Quota estimates are best effort and do not gate history. */
      });
  }, []);

  useEffect(() => {
    let cancelled = false;
    void refreshLibrary();
    if (__DEV_TEST_BOOKS__) {
      void (async () => {
        try {
          const res = await fetch('./__dev-test-books/manifest.json');
          if (!res.ok) return;
          const data = (await res.json()) as { files?: DevTestBookItem[] };
          if (!cancelled && Array.isArray(data.files)) {
            setDevBooks(data.files);
          }
        } catch {
          // Dev endpoint serves local test books only; it is absent when missing.
        }
      })();
    }

    const triggerAutoSync = (engine: NonNullable<ReturnType<typeof getCloudSyncEngine>>) => {
      void getConnectionStore()
        .waitForHydration()
        .then(() => {
          if (cancelled) return;
          return engine.syncIfStale(20_000);
        })
        .then((res) => {
          if (!cancelled && res?.outcome === 'synced') {
            void refreshLibrary();
          }
        });
    };

    const unsubGlobalSync = subscribeSyncUpdated(() => {
      if (!cancelled) {
        void refreshLibrary();
      }
    });

    const existingEngine = getCloudSyncEngine();
    let unsubEngineReady: (() => void) | undefined;
    if (existingEngine) {
      triggerAutoSync(existingEngine);
    } else {
      unsubEngineReady = subscribeSyncEngineConfigured((engine) => {
        triggerAutoSync(engine);
      });
    }

    return () => {
      cancelled = true;
      // oxlint-disable-next-line react-hooks/exhaustive-deps -- Invalidate the latest request, including ones started after mount.
      ++refreshSeqRef.current;
      unsubGlobalSync();
      unsubEngineReady?.();
    };
  }, [refreshLibrary]);
  return {
    books,
    booksLoaded,
    historyItems,
    progressIndex,
    thumbRev,
    storageBreakdown,
    devBooks,
    refreshLibrary,
  };
}
