import { WebHeavyComputeAdapter } from './compute';
import { isTauri } from './env';
import type { LocalFileStore, PlatformAdapter, StorageEstimate } from './types';

class InMemoryFallbackFileStore implements LocalFileStore {
  private readonly files = new Map<string, Blob>();

  async writeFromStream(
    key: string,
    stream: ReadableStream<Uint8Array>,
    onProgress?: (bytesWritten: number) => void
  ): Promise<number> {
    const reader = stream.getReader();
    const parts: ArrayBuffer[] = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          const copy = new Uint8Array(value.byteLength);
          copy.set(value);
          parts.push(copy.buffer);
          total += value.byteLength;
          onProgress?.(total);
        }
      }
    } finally {
      reader.releaseLock();
    }
    this.files.set(key, new Blob(parts));
    return total;
  }

  async writeBytes(key: string, data: Uint8Array): Promise<void> {
    const copy = new Uint8Array(data.byteLength);
    copy.set(data);
    this.files.set(key, new Blob([copy.buffer]));
  }

  async getFile(key: string): Promise<Blob | null> {
    return this.files.get(key) ?? null;
  }

  async exists(key: string): Promise<boolean> {
    return this.files.has(key);
  }

  async getSize(key: string): Promise<number> {
    return this.files.get(key)?.size ?? 0;
  }

  async deleteFile(key: string): Promise<void> {
    this.files.delete(key);
  }

  async listKeys(): Promise<string[]> {
    return [...this.files.keys()];
  }
}

export class WebPlatformAdapter implements PlatformAdapter {
  readonly isNative = false;
  readonly fileStore: LocalFileStore;
  readonly compute = new WebHeavyComputeAdapter();

  constructor(fileStore: LocalFileStore = new InMemoryFallbackFileStore()) {
    this.fileStore = fileStore;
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
      return await navigator.storage.persist();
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
