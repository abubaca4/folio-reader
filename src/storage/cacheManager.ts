import { setLanguagePreference } from '@/i18n';
import { getPlatform } from '@/platform';
import type { LocalFileStore } from '@/platform/types';
import type { BookMetadata } from '@/types/book';
import type { CacheLimitPreset } from '@/types/reader';
import {
  clearAllPartialDownloads,
  clearAppServiceData,
  deleteBookContentData,
  deleteBookState,
  deleteCoverThumbnail,
  deletePartialDownload,
  estimateAppServiceData,
  estimateParsedBooksContentBytes,
  getBookMetadata,
  getBookState,
  listAllPartialDownloads,
  listBooks,
  PARTIAL_DOWNLOAD_MAX_AGE_MS,
  updateCachedBookFields,
} from './db';
import { deleteCoverThumbnailForBook } from './coverThumbnails';
import { stripLocalCloudCachePrefix } from './providers';
import { normalizePathSuffix } from '@/sync/bookIdentity';
import {
  removeLocalProgressIndexEntries,
  upsertLocalProgressIndexForBook,
} from '@/sync/localHistory';
import { resetAllSettingsToDefaults } from './settingsStore';
import { clearPdfPasswords, forgetPdfPassword } from '@/parsers/pdfPassword';

export type { CacheLimitPreset };

const PRESET_BYTES: Record<Exclude<CacheLimitPreset, 'auto'>, number> = {
  '500mb': 500 * 1024 * 1024,
  '1gb': 1024 * 1024 * 1024,
  '2gb': 2 * 1024 * 1024 * 1024,
};

export class CacheQuotaExceededError extends Error {
  constructor(message = 'Browser storage quota exceeded even after evicting unpinned books') {
    super(message);
    this.name = 'CacheQuotaExceededError';
  }
}

export function resolveSoftLimitBytes(preset: CacheLimitPreset, quotaBytes: number): number {
  if (preset !== 'auto') {
    return PRESET_BYTES[preset];
  }
  if (quotaBytes > 0) {
    // Auto uses 50% of available browser quota, capped at 2 GB.
    return Math.min(Math.floor(quotaBytes * 0.5), PRESET_BYTES['2gb']);
  }
  return PRESET_BYTES['1gb'];
}

export function isQuotaExceededError(err: unknown): boolean {
  if (err instanceof DOMException) {
    return err.name === 'QuotaExceededError' || err.name === 'NS_ERROR_DOM_QUOTA_REACHED';
  }
  if (err instanceof Error) {
    return err.name === 'QuotaExceededError' || err.message.includes('QuotaExceededError');
  }
  return false;
}

export interface EvictionResult {
  evictedPathHashes: string[];
  evictedPinned: boolean;
  freedBytes: number;
}

export interface StorageBreakdown {
  bookCount: number;
  pinnedBookCount: number;
  unpinnedBookCount: number;
  bookCacheBytes: number;
  unpinnedBookCacheBytes: number;
  readingStatesCount: number;
  readingStatesBytes: number;
  customAssetsCount: number;
  customAssetsBytes: number;
  coverThumbnailsCount: number;
  coverThumbnailsBytes: number;
  appShellBytes: number;
  totalBrowserUsageBytes: number;
  quotaBytes: number;
  availableBytes: number;
  persisted: boolean;
}

/** Payload only: the caller decides whether to retain or delete history and state. */
export async function removeBookPayload(pathHash: string, fileStore: LocalFileStore) {
  const { meta, releasedKey } = await deleteBookContentData(pathHash);
  if (releasedKey) await fileStore.deleteFile(releasedKey);
  return meta;
}

async function removeBookHistoryEntries(meta: BookMetadata, pathHash: string): Promise<void> {
  const canonicalBookId =
    meta.syncBookId ?? `bk_${(meta.contentHash || meta.pathHash).slice(0, 24)}`;
  const cleanRel = meta.relativePath
    ? stripLocalCloudCachePrefix(meta.relativePath).replace(/^\/+/, '').toLowerCase()
    : '';
  // A cloud URI/path may identify the outer archive rather than the selected entry.
  const entrySpecificPath = !meta.archiveInnerPath || cleanRel.includes('::');
  const sourcePathKey =
    meta.sourceId && cleanRel && entrySpecificPath ? `${meta.sourceId}:${cleanRel}` : undefined;
  await deleteCoverThumbnailForBook({
    bookId: canonicalBookId,
    pathHash,
    sourcePathKey,
  }).catch(() => {});
  await removeLocalProgressIndexEntries({
    bookId: canonicalBookId,
    sourceUri: meta.archiveInnerPath ? undefined : meta.sourceUri,
    pathSuffix:
      !meta.sourceUri && !meta.sourceId && meta.relativePath && entrySpecificPath
        ? normalizePathSuffix(meta.relativePath)
        : undefined,
  }).catch(() => {});
}

async function getQuotaEvictionCandidates(
  protectedPaths: ReadonlySet<string>,
  pinned: boolean
): Promise<BookMetadata[]> {
  return (await listBooks())
    .filter((book) => Boolean(book.isPinned) === pinned && !protectedPaths.has(book.pathHash))
    .sort((a, b) => (a.lastOpenedAt || a.addedAt) - (b.lastOpenedAt || b.addedAt));
}

async function getCurrentUnpinnedCandidate(
  candidate: BookMetadata
): Promise<BookMetadata | undefined> {
  const current = await getBookMetadata(candidate.pathHash);
  return current && !current.isPinned && current.opfsKey === candidate.opfsKey
    ? current
    : undefined;
}

export class CacheManager {
  private readonly fileStore: LocalFileStore;
  private persistenceRequested = false;

  constructor(fileStore: LocalFileStore = getPlatform().fileStore) {
    this.fileStore = fileStore;
  }

  async ensurePersistentStorage(): Promise<boolean> {
    if (this.persistenceRequested) {
      const est = await getPlatform().estimateStorage();
      return est.persisted;
    }
    this.persistenceRequested = true;
    return getPlatform().requestPersistence();
  }

  async touchBookOpened(pathHash: string): Promise<void> {
    await updateCachedBookFields(pathHash, {
      lastOpenedAt: Date.now(),
      cachedWithoutReading: undefined,
    });
  }

  async setPinned(pathHash: string, isPinned: boolean): Promise<BookMetadata | undefined> {
    if (isPinned) {
      await this.ensurePersistentStorage().catch(() => false);
    }
    return updateCachedBookFields(pathHash, { isPinned });
  }

  async evictBook(pathHash: string): Promise<number> {
    const meta = await getBookMetadata(pathHash);
    if (meta) {
      const state = await getBookState(pathHash);
      await upsertLocalProgressIndexForBook(meta, state, { skipMetaWrite: true }).catch(() => {});
    }
    const removed = await removeBookPayload(pathHash, this.fileStore);
    return removed?.fileSize ?? 0;
  }

  /**
   * Removes cached book payloads (`OPFS` binary, parsed `chapters`, `footnotes`, `assets`,
   * and `books` metadata) while preserving the book's reading history and progress in local
   * IndexedDB `progressIndex` + `states`.
   */
  async removeBookFromCache(pathHash: string): Promise<number> {
    return this.evictBook(pathHash);
  }

  /**
   * Deletes local cached book bytes/parsed content AND removes the book's local reading state
   * and local history entry. Does not touch any remote cloud files.
   */
  async removeFromHistory(
    pathHash: string,
    options?: { preserveIndexEntry?: boolean }
  ): Promise<number> {
    // The device-local PDF password goes with the history entry.
    forgetPdfPassword(pathHash);
    const meta = await removeBookPayload(pathHash, this.fileStore);
    await deleteBookState(pathHash);
    if (meta && !options?.preserveIndexEntry) {
      await removeBookHistoryEntries(meta, pathHash);
    } else {
      await deleteCoverThumbnail(pathHash).catch(() => {});
    }
    return meta?.fileSize ?? 0;
  }

  async clearUnpinnedBookCache(): Promise<EvictionResult> {
    return this.clearUnpinned();
  }

  async clearUnpinned(): Promise<EvictionResult> {
    const books = await listBooks();
    const unpinned = books.filter((b) => !b.isPinned);
    const evictedPathHashes: string[] = [];
    let freedBytes = 0;
    for (const book of unpinned) {
      freedBytes += await this.evictBook(book.pathHash);
      evictedPathHashes.push(book.pathHash);
    }
    await this.clearAllPartialDownloadsWithFiles().catch(() => {});
    return { evictedPathHashes, evictedPinned: false, freedBytes };
  }

  /**
   * Purges expired (older than 7 days) `.part` files and `partialDownloads` checkpoints.
   */
  async purgeExpiredPartialDownloads(
    maxAgeMs = PARTIAL_DOWNLOAD_MAX_AGE_MS,
    now = Date.now()
  ): Promise<number> {
    const all = await listAllPartialDownloads();
    let removed = 0;
    for (const rec of all) {
      if (now - rec.updatedAt > maxAgeMs) {
        if (rec.partOpfsKey) {
          await this.fileStore.deleteFile(rec.partOpfsKey).catch(() => {});
        }
        await deletePartialDownload(rec.key);
        removed += 1;
      }
    }
    return removed;
  }

  async clearAllPartialDownloadsWithFiles(): Promise<void> {
    const all = await listAllPartialDownloads();
    for (const rec of all) {
      if (rec.partOpfsKey) {
        await this.fileStore.deleteFile(rec.partOpfsKey).catch(() => {});
      }
    }
    await clearAllPartialDownloads();
  }

  /**
   * Computes actual cached book payload sizes separately from reading states,
   * custom fonts/backgrounds, and app shell/browser overhead.
   */
  async getStorageBreakdown(): Promise<StorageBreakdown> {
    const [books, estimate, idbPerBook, serviceData] = await Promise.all([
      listBooks(),
      getPlatform().estimateStorage(),
      estimateParsedBooksContentBytes(),
      estimateAppServiceData(),
    ]);

    const pinnedKeys = new Set(books.filter((b) => b.isPinned).map((b) => b.opfsKey));
    const seenOpfsKeys = new Set<string>();
    let bookCacheBytes = 0;
    let unpinnedBookCacheBytes = 0;
    let pinnedBookCount = 0;
    let unpinnedBookCount = 0;

    for (const book of books) {
      let rawBytes = 0;
      if (book.opfsKey && !seenOpfsKeys.has(book.opfsKey)) {
        seenOpfsKeys.add(book.opfsKey);
        rawBytes = await this.fileStore.getSize(book.opfsKey);
      }
      const parsedBytes = idbPerBook.get(book.pathHash) ?? 0;
      const totalForBook = rawBytes + parsedBytes;
      bookCacheBytes += totalForBook;
      if (book.isPinned) {
        pinnedBookCount += 1;
      } else {
        unpinnedBookCount += 1;
        unpinnedBookCacheBytes += parsedBytes;
      }
      if (!pinnedKeys.has(book.opfsKey)) {
        unpinnedBookCacheBytes += rawBytes;
      }
    }

    const totalBrowserUsageBytes = Math.max(0, estimate.usage);
    const quotaBytes = Math.max(0, estimate.quota);
    const availableBytes = Math.max(0, quotaBytes - totalBrowserUsageBytes);
    const accountedBytes =
      bookCacheBytes +
      serviceData.readingStatesBytes +
      serviceData.customAssetsBytes +
      serviceData.coverThumbnailsBytes;
    const appShellBytes = Math.max(0, totalBrowserUsageBytes - accountedBytes);

    return {
      bookCount: books.length,
      pinnedBookCount,
      unpinnedBookCount,
      bookCacheBytes,
      unpinnedBookCacheBytes,
      readingStatesCount: serviceData.readingStatesCount,
      readingStatesBytes: serviceData.readingStatesBytes,
      customAssetsCount: serviceData.customAssetsCount,
      customAssetsBytes: serviceData.customAssetsBytes,
      coverThumbnailsCount: serviceData.coverThumbnailsCount,
      coverThumbnailsBytes: serviceData.coverThumbnailsBytes,
      appShellBytes,
      totalBrowserUsageBytes,
      quotaBytes,
      availableBytes,
      persisted: estimate.persisted,
    };
  }

  /**
   * Clears local reading states, custom fonts/backgrounds, and settings without deleting cached books.
   */
  async clearAppAndServiceData(): Promise<void> {
    const partials = await listAllPartialDownloads().catch(() => []);
    for (const rec of partials) {
      if (rec.partOpfsKey) {
        await this.fileStore.deleteFile(rec.partOpfsKey).catch(() => {});
      }
    }
    await clearAppServiceData();
    clearPdfPasswords();
    resetAllSettingsToDefaults();
    setLanguagePreference('auto');
  }

  /**
   * Enforces the soft cache limit by evicting the oldest opened unpinned books first.
   */
  async enforceSoftLimit(
    preset: CacheLimitPreset = 'auto',
    protectedPathHash?: string,
    protectedPaths: readonly string[] = []
  ): Promise<EvictionResult> {
    const estimate = await getPlatform().estimateStorage();
    const limitBytes = resolveSoftLimitBytes(preset, estimate.quota);
    const books = await listBooks();
    const totalBookBytes = books.reduce((sum, b) => sum + b.fileSize, 0);

    if (totalBookBytes <= limitBytes) {
      return { evictedPathHashes: [], evictedPinned: false, freedBytes: 0 };
    }

    const candidates = books
      .filter(
        (b) =>
          !b.isPinned && b.pathHash !== protectedPathHash && !protectedPaths.includes(b.pathHash)
      )
      .sort((a, b) => (a.lastOpenedAt || a.addedAt) - (b.lastOpenedAt || b.addedAt));

    let currentBytes = totalBookBytes;
    const evictedPathHashes: string[] = [];
    let freedBytes = 0;

    for (const candidate of candidates) {
      if (currentBytes <= limitBytes) break;
      const freed = await this.evictBook(candidate.pathHash);
      freedBytes += freed;
      currentBytes = Math.max(0, currentBytes - freed);
      evictedPathHashes.push(candidate.pathHash);
    }

    return { evictedPathHashes, evictedPinned: false, freedBytes };
  }

  /**
   * Executes a storage-writing operation with automatic LRU eviction retry on `QuotaExceededError`.
   */
  async runWithQuotaRecovery<T>(
    operation: () => Promise<T>,
    options?: {
      protectedPathHash?: string;
      protectedPathHashes?: readonly string[];
      allowPinnedFallback?: boolean;
      onPinnedEvictionWarning?: (evictedTitles: string[]) => void;
    }
  ): Promise<T> {
    try {
      return await operation();
    } catch (err) {
      if (!isQuotaExceededError(err)) {
        throw err;
      }

      const protectedPaths = new Set(options?.protectedPathHashes);
      if (options?.protectedPathHash) protectedPaths.add(options.protectedPathHash);
      const candidates = await getQuotaEvictionCandidates(protectedPaths, false);
      // A single eviction may already make enough room, particularly for a
      // small metadata transaction. Recheck pins before each eviction.
      for (const candidate of candidates) {
        const current = await getCurrentUnpinnedCandidate(candidate);
        if (!current) continue;
        await this.evictBook(current.pathHash);
        try {
          return await operation();
        } catch (retryErr) {
          if (!isQuotaExceededError(retryErr)) throw retryErr;
        }
      }

      if (options?.allowPinnedFallback) {
        const [victim] = await getQuotaEvictionCandidates(protectedPaths, true);
        if (victim) {
          await this.evictBook(victim.pathHash);
          options.onPinnedEvictionWarning?.([victim.title]);
          return await operation();
        }
      }

      throw new CacheQuotaExceededError();
    }
  }
}
