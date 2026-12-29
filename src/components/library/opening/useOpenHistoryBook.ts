import { formats } from '@/parsers/core/formats';
import { type UnifiedHistoryItem } from '@/components/library/recentHistory';
import { useI18n } from '@/i18n';
import { navigateTo } from '@/router/hashRouter';
import { CacheManager, stripLocalCloudCachePrefix } from '@/storage';
import type { BookSourceProvider } from '@/storage/providers';
import { hasRemoteBookVersionChanged } from '@/sync';
import type { LibraryOpen, OpenIntent } from './useLibraryOpenIntent';
import type { useCloudBookOpening } from './useCloudBookOpening';
import { rememberLibraryScroll } from '../view/useLibraryRoute';
import {
  getConnectedCloudBookSources,
  isLocalOriginItem,
  resolveProviderForCloudItem,
} from './librarySources';

function isSupportedReaderFormat(format: string): boolean {
  const lower = format.trim().toLowerCase();
  return Object.prototype.hasOwnProperty.call(formats, lower);
}

async function probeCloudMetadata(provider: BookSourceProvider, path: string) {
  let timeout: number | undefined;
  try {
    return await Promise.race([
      provider.getFileMeta(path),
      new Promise<null>((resolve) => {
        timeout = window.setTimeout(() => resolve(null), 2500);
      }),
    ]);
  } catch {
    // Metadata is optional: use the cached copy or the known history path.
    return null;
  } finally {
    window.clearTimeout(timeout);
  }
}

async function tryOpenCloudHistoryItem(
  openCloudEntry: ReturnType<typeof useCloudBookOpening>,
  intent: OpenIntent,
  item: UnifiedHistoryItem,
  pinAfterImport: boolean,
  cacheOnly: boolean
): Promise<boolean> {
  if (isLocalOriginItem(item) || !item.relativePath) return false;
  const provider = await resolveProviderForCloudItem(item);
  if (!intent.current()) return true;
  if (!provider) return false;
  const path = stripLocalCloudCachePrefix(item.relativePath).split('::')[0]!;
  const liveMeta = await probeCloudMetadata(provider, path);
  if (!intent.current()) return true;
  await openCloudEntry(
    intent,
    provider,
    liveMeta ?? {
      id: item.bookId ?? path,
      name: item.archiveInnerPath ? path.split('/').pop() || item.fileName : item.fileName,
      relativePath: path,
      isFolder: false,
      size: item.fileSize ?? 0,
      mtime: item.lastReadAt,
    },
    { cacheOnly, pinAfterCache: pinAfterImport, archiveInnerPath: item.archiveInnerPath }
  );
  return true;
}

export function useOpenHistoryBook(
  open: LibraryOpen,
  openCloudEntry: ReturnType<typeof useCloudBookOpening>,
  refreshLibrary: () => Promise<void>,
  showToast: (message: string) => void
) {
  const { t } = useI18n();
  const { beginOpen, setBusyLabel, pickLocalFile, setUncachedPromptState } = open;
  const openUncachedHistoryItem = async (
    intent: OpenIntent,
    item: UnifiedHistoryItem,
    pinAfterImport: boolean,
    cacheOnly = pinAfterImport
  ) => {
    if (!isSupportedReaderFormat(item.format)) {
      showToast(t('library.unsupportedFormatToast', { format: `.${item.format.toLowerCase()}` }));
      return;
    }
    setBusyLabel(t('common.loading'));
    if (
      !isLocalOriginItem(item) &&
      item.relativePath &&
      (await tryOpenCloudHistoryItem(openCloudEntry, intent, item, pinAfterImport, cacheOnly))
    )
      return;
    if (!intent.current()) return;
    if (cacheOnly && !pinAfterImport) {
      setBusyLabel(null);
      showToast(t('library.cacheSourceUnavailable'));
      return;
    }
    const connectedSources = await getConnectedCloudBookSources();
    if (!intent.current()) return;
    setBusyLabel(null);
    if (connectedSources.length === 0) {
      pickLocalFile(intent, { item, pinAfterImport });
      return;
    }
    setUncachedPromptState({
      item,
      sources: connectedSources,
      pinAfterImport,
    });
  };

  const handleOpenHistoryItem = async (item: UnifiedHistoryItem) => {
    rememberLibraryScroll(null);
    const intent = beginOpen();
    if (item.localBook) {
      const cached = item.localBook;
      const online = typeof navigator === 'undefined' || navigator.onLine !== false;
      if (online && cached.sourceId && cached.opfsKey) {
        setBusyLabel(t('common.loading'));
        const provider = await resolveProviderForCloudItem(cached).catch(() => null);
        if (!intent.current()) return;
        if (provider) {
          const outerPath = stripLocalCloudCachePrefix(cached.relativePath).split('::')[0]!;
          const liveMeta = await probeCloudMetadata(provider, outerPath);
          if (!intent.current()) return;
          if (liveMeta && !liveMeta.isFolder && hasRemoteBookVersionChanged(cached, liveMeta)) {
            await openCloudEntry(intent, provider, liveMeta, {
              preferredMember: cached.archiveInnerPath ? cached : undefined,
            });
            return;
          }
        }
      }
      navigateTo({ name: 'reader', pathHash: cached.pathHash });
      return;
    }
    await openUncachedHistoryItem(intent, item, false);
  };

  const toggleCachedPin = async (item: UnifiedHistoryItem) => {
    if (!item.localBook) return;
    const cache = new CacheManager();
    // One pinned copy is enough for offline reading. Unpin all copies represented
    // by the active badge, including an older source that is no longer visible.
    const targets = item.isPinned
      ? (item.copies ?? [item]).filter((copy) => copy.localBook?.isPinned)
      : [item];
    for (const copy of targets) {
      if (copy.localBook) await cache.setPinned(copy.localBook.pathHash, !item.isPinned);
    }
    await refreshLibrary();
  };

  const handleTogglePinHistoryItem = async (item: UnifiedHistoryItem) => {
    const intent = beginOpen();
    if (item.localBook) {
      await toggleCachedPin(item);
      return;
    }
    await openUncachedHistoryItem(intent, item, true);
  };
  return { openUncachedHistoryItem, handleOpenHistoryItem, handleTogglePinHistoryItem };
}
