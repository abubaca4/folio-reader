import { IndexedDBFallbackFileStore } from '@/storage/db';
import { OPFSFileStore } from '@/storage/opfsStore';
import { WebHeavyComputeAdapter } from './compute';
import { isTauri } from './env';
import type { LocalFileStore, PlatformAdapter, StorageEstimate } from './types';

export class WebPlatformAdapter implements PlatformAdapter {
  readonly isNative = false;
  readonly fileStore: LocalFileStore;
  readonly compute = new WebHeavyComputeAdapter();

  constructor(fileStore?: LocalFileStore) {
    this.fileStore = fileStore ?? new OPFSFileStore(new IndexedDBFallbackFileStore());
  }

  async estimateStorage(): Promise<StorageEstimate> {
    if (typeof navigator === 'undefined' || !navigator.storage?.estimate) {
      return { usage: 0, quota: 0, persisted: false };
    }
    const estimate = await navigator.storage.estimate();
    const persisted = navigator.storage.persisted ? await navigator.storage.persisted() : false;
    return {
      usage: estimate.usage ?? 0,
      quota: estimate.quota ?? 0,
      persisted,
    };
  }

  async requestPersistence(): Promise<boolean> {
    if (typeof navigator === 'undefined' || !navigator.storage?.persist) {
      return false;
    }
    try {
      if (navigator.storage.persisted && (await navigator.storage.persisted())) {
        return true;
      }
      // Firefox prompts a doorhanger that can leave persist() pending indefinitely
      // if ignored or running headless, so never block book operations on it.
      return await Promise.race([
        navigator.storage.persist(),
        new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 300)),
      ]);
    } catch {
      return false;
    }
  }
}

export function createWebPlatform(fileStore?: LocalFileStore): PlatformAdapter {
  if (isTauri()) {
    // Phase 6 will attach native Tauri adapters here.
    return new WebPlatformAdapter(fileStore);
  }
  return new WebPlatformAdapter(fileStore);
}
