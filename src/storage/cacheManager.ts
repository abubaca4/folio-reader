import { getPlatform } from '@/platform';
import type { LocalFileStore } from '@/platform/types';
import type { BookMetadata } from '@/types/book';
import type { CacheLimitPreset } from '@/types/reader';
import {
  deleteBookContentData,
  getBookMetadata,
  listBooks,
  putBookMetadata,
} from './db';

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
    return (
      err.name === 'QuotaExceededError' ||
      err.name === 'NS_ERROR_DOM_QUOTA_REACHED'
    );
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
    const existing = await getBookMetadata(pathHash);
    if (!existing) return;
    await putBookMetadata({
      ...existing,
      lastOpenedAt: Date.now(),
    });
  }

  async setPinned(pathHash: string, isPinned: boolean): Promise<BookMetadata | undefined> {
    const existing = await getBookMetadata(pathHash);
    if (!existing) return undefined;
    if (isPinned) {
      await this.ensurePersistentStorage();
    }
    const updated: BookMetadata = {
      ...existing,
      isPinned,
    };
    await putBookMetadata(updated);
    return updated;
  }

  async evictBook(pathHash: string): Promise<number> {
    const meta = await getBookMetadata(pathHash);
    const size = meta?.fileSize ?? 0;
    if (meta?.opfsKey) {
      await this.fileStore.deleteFile(meta.opfsKey);
    }
    await deleteBookContentData(pathHash);
    return size;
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
    return { evictedPathHashes, evictedPinned: false, freedBytes };
  }

  /**
   * Enforces the soft cache limit by evicting the oldest opened unpinned books first.
   */
  async enforceSoftLimit(
    preset: CacheLimitPreset = 'auto',
    protectedPathHash?: string
  ): Promise<EvictionResult> {
    const estimate = await getPlatform().estimateStorage();
    const limitBytes = resolveSoftLimitBytes(preset, estimate.quota);
    const books = await listBooks();
    const totalBookBytes = books.reduce((sum, b) => sum + b.fileSize, 0);

    if (totalBookBytes <= limitBytes) {
      return { evictedPathHashes: [], evictedPinned: false, freedBytes: 0 };
    }

    const candidates = books
      .filter((b) => !b.isPinned && b.pathHash !== protectedPathHash)
      .sort((a, b) => a.lastOpenedAt - b.lastOpenedAt);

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

      const books = await listBooks();
      const unpinned = books
        .filter((b) => !b.isPinned && b.pathHash !== options?.protectedPathHash)
        .sort((a, b) => a.lastOpenedAt - b.lastOpenedAt);

      if (unpinned.length > 0) {
        // Evict oldest half (at least 1) of unpinned books, then retry.
        const countToEvict = Math.max(1, Math.ceil(unpinned.length / 2));
        for (let i = 0; i < countToEvict; i++) {
          const target = unpinned[i];
          if (target) {
            await this.evictBook(target.pathHash);
          }
        }
        try {
          return await operation();
        } catch (retryErr) {
          if (!isQuotaExceededError(retryErr)) {
            throw retryErr;
          }
        }
      }

      // Evict remaining unpinned books if any remain.
      const remaining = (await listBooks())
        .filter((b) => !b.isPinned && b.pathHash !== options?.protectedPathHash)
        .sort((a, b) => a.lastOpenedAt - b.lastOpenedAt);
      for (const b of remaining) {
        await this.evictBook(b.pathHash);
      }

      try {
        return await operation();
      } catch (secondRetryErr) {
        if (!isQuotaExceededError(secondRetryErr)) {
          throw secondRetryErr;
        }
      }

      if (options?.allowPinnedFallback) {
        const pinned = (await listBooks())
          .filter((b) => b.isPinned && b.pathHash !== options?.protectedPathHash)
          .sort((a, b) => a.lastOpenedAt - b.lastOpenedAt);
        if (pinned.length > 0) {
          const evictedTitles: string[] = [];
          const victim = pinned[0];
          if (victim) {
            await this.evictBook(victim.pathHash);
            evictedTitles.push(victim.title);
          }
          options?.onPinnedEvictionWarning?.(evictedTitles);
          return await operation();
        }
      }

      throw new CacheQuotaExceededError();
    }
  }
}
