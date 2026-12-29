import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import { useI18n } from '@/i18n';
import { formatCloudError } from '@/storage';
import { getCloudSyncEngine } from '@/sync';

export function useLibraryFeedback(refreshLibrary: () => Promise<void>) {
  const { t } = useI18n();
  const [isSyncingDrawer, setIsSyncingDrawer] = useState(false);
  const [toastMsg, setToastMsg] = useState<string | null>(null);
  const toastTimerRef = useRef<number | null>(null);
  const showToast = useCallback((message: string) => {
    setToastMsg(message);
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current);
    }
    toastTimerRef.current = window.setTimeout(() => {
      setToastMsg(null);
      toastTimerRef.current = null;
    }, 3200);
  }, []);

  useEffect(() => {
    return () => {
      if (toastTimerRef.current !== null) {
        window.clearTimeout(toastTimerRef.current);
      }
    };
  }, []);

  const handleManualLibrarySync = useCallback(async () => {
    const engine = getCloudSyncEngine();
    if (!engine || isSyncingDrawer) return;
    setIsSyncingDrawer(true);
    try {
      const res = await engine.syncNow({ forcePull: true, fullPush: true });
      await refreshLibrary();
      if (res.outcome === 'synced') {
        if (res.failedBookUpdates) {
          showToast(t('reader.bookUpdatesPending', { count: res.failedBookUpdates }));
        } else if (res.syncedBooks > 0 || res.pulledBooks > 0) {
          showToast(
            t('library.syncSummaryToast', {
              uploaded: res.syncedBooks,
              updated: res.pulledBooks,
            })
          );
        } else {
          showToast(t('reader.syncCompletedCloud'));
        }
      } else if (res.outcome === 'offline') {
        showToast(t('library.syncOfflineToast'));
      } else if (res.outcome === 'unauthenticated') {
        showToast(t('library.cloudNotConnectedError'));
      } else if (res.outcome === 'error') {
        showToast(formatCloudError(res, t));
      }
    } catch (err) {
      console.error('[LibraryView] Manual sync failed:', err);
      showToast(formatCloudError(err, t));
    } finally {
      setIsSyncingDrawer(false);
    }
  }, [isSyncingDrawer, refreshLibrary, showToast, t]);
  return { isSyncingDrawer, toastMsg, showToast, handleManualLibrarySync };
}
