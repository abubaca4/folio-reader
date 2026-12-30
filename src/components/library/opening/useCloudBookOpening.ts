import { offerCloudArchive } from '@/components/archive/useArchiveChoice';
import { useI18n } from '@/i18n';
import { showBookOpenError } from '@/i18n/bookOpenError';
import { formatCloudBookOpenFallback } from '@/i18n/cloudBookOpenError';
import { BookParseError } from '@/parsers/import/bookParseError';
import { loadSavedZipCodepage } from '@/parsers/import/zipCodepage';
import { navigateTo } from '@/router/hashRouter';
import type { BookSourceProvider, CloudFileEntry } from '@/storage/providers';
import { getCloudSyncEngine, openOrCacheCloudBook } from '@/sync';
import type { BookMetadata } from '@/types/book';
import { formatBytes } from '@/utils/formatBytes';
import type { LibraryOpen, OpenIntent } from './useLibraryOpenIntent';

export function useCloudBookOpening(
  open: LibraryOpen,
  refreshLibrary: () => Promise<void>,
  setCloudLookupHint: (hint: string | null) => void,
  showToast: (message: string) => void
) {
  const { t } = useI18n();
  const { setBusyLabel, setArchiveChoice, setErrorMsg, setPartialRefreshNonce } = open;
  const finishOpening = async (
    result: Exclude<
      Awaited<ReturnType<typeof openOrCacheCloudBook>>,
      { kind: 'archive-directory' }
    >,
    intent: OpenIntent,
    name: string,
    cacheOnly?: boolean
  ) => {
    if (!intent.current()) return;
    await refreshLibrary();
    if (!intent.current()) return;
    if (result.kind === 'book' && result.updatedFromCloud) {
      showToast(t('library.cloudBookRefreshed', { name: result.metadata.title || name }));
    }
    if (!cacheOnly) {
      setCloudLookupHint(null);
      navigateTo({ name: 'reader', pathHash: result.metadata.pathHash });
    }
  };
  const openCloudEntry = async (
    intent: OpenIntent,
    sourceProvider: BookSourceProvider,
    entry: CloudFileEntry,
    { cacheOnly, pinAfterCache, preferredMember, archiveInnerPath }: CloudOpenOptions = {}
  ) => {
    if (!intent.current()) return;
    try {
      setBusyLabel(
        t(cacheOnly ? 'library.downloadingBook' : 'library.downloadAndOpen', {
          name: entry.name,
        })
      );
      const res = await openOrCacheCloudBook({
        sourceProvider,
        entry,
        zipCodepage: loadSavedZipCodepage(),
        pinAfterCache,
        cacheOnly,
        preferredMember,
        archiveInnerPath,
        syncEngine: getCloudSyncEngine(),
        signal: intent.signal,
        ...cloudOpeningProgress(intent, entry.name, t, setBusyLabel),
      });
      if (res.kind === 'archive-directory') {
        offerCloudArchive(res, setArchiveChoice, intent.current(), cacheOnly);
        return;
      }
      await finishOpening(res, intent, entry.name, cacheOnly);
    } catch (err) {
      if (!intent.current()) return;
      const shown = showBookOpenError(err, t, setErrorMsg, {
        fallback: formatCloudBookOpenFallback,
      });
      if (shown && err instanceof BookParseError) await refreshLibrary();
    } finally {
      if (intent.current()) {
        setBusyLabel(null);
        setPartialRefreshNonce((n) => n + 1);
      }
    }
  };
  return openCloudEntry;
}

interface CloudOpenOptions {
  cacheOnly?: boolean;
  pinAfterCache?: boolean;
  preferredMember?: BookMetadata;
  archiveInnerPath?: string;
}

function cloudOpeningProgress(
  intent: OpenIntent,
  name: string,
  t: ReturnType<typeof useI18n>['t'],
  setBusyLabel: (message: string) => void
): Pick<Parameters<typeof openOrCacheCloudBook>[0], 'onDownloadProgress' | 'onProgress'> {
  return {
    onDownloadProgress: (dl) => {
      if (!intent.current()) return;
      setBusyLabel(
        t(dl.resuming ? 'library.resumingDownloadProgress' : 'library.downloadingProgress', {
          name,
          percent: dl.percent,
          downloaded: formatBytes(dl.downloadedBytes),
          total: dl.totalBytes > 0 ? formatBytes(dl.totalBytes) : '?',
        })
      );
    },
    onProgress: (prog) => {
      if (intent.current() && (prog.percent >= 20 || prog.stage !== 'reading')) {
        setBusyLabel(t('library.parsingProgress', { name, percent: prog.percent }));
      }
    },
  };
}
