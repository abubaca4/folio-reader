import { readStreamToBytes } from '@/utils/streams/readStreamToBytes';
import type { LocalFileStore } from '@/platform/types';
import { getFolioDB } from './schema';

/**
 * IndexedDB-backed fallback file store used when OPFS is unavailable (e.g. restricted private mode or unit tests).
 */
export class IndexedDBFallbackFileStore implements LocalFileStore {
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
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const part of parts) {
      const view = new Uint8Array(part);
      merged.set(view, offset);
      offset += view.byteLength;
    }
    const db = await getFolioDB();
    await db.put('rawFilesFallback', {
      key,
      data: merged.buffer,
      updatedAt: Date.now(),
    });
    return total;
  }

  async writeBytes(key: string, data: Uint8Array): Promise<void> {
    const copy = new Uint8Array(data.byteLength);
    copy.set(data);
    const db = await getFolioDB();
    await db.put('rawFilesFallback', {
      key,
      data: copy.buffer,
      updatedAt: Date.now(),
    });
  }

  async writeChunkAtOffset(
    key: string,
    offset: number,
    data: Uint8Array | ReadableStream<Uint8Array>,
    options?: { truncate?: boolean; onChunkBytes?: (deltaBytes: number) => void }
  ): Promise<number> {
    let incoming: Uint8Array;
    if (data instanceof Uint8Array) {
      incoming = data;
      options?.onChunkBytes?.(data.byteLength);
    } else {
      incoming = await readStreamToBytes(data, options?.onChunkBytes);
    }

    const db = await getFolioDB();
    const safeOffset = options?.truncate ? 0 : Math.max(0, offset);
    const existingRow = safeOffset > 0 ? await db.get('rawFilesFallback', key) : undefined;
    const prevBytes = existingRow ? new Uint8Array(existingRow.data) : new Uint8Array(0);
    const nextLen = Math.max(
      safeOffset > 0 ? prevBytes.byteLength : 0,
      safeOffset + incoming.byteLength
    );
    const nextBuf = new Uint8Array(nextLen);
    if (safeOffset > 0 && prevBytes.byteLength > 0) {
      nextBuf.set(prevBytes.subarray(0, Math.min(prevBytes.byteLength, safeOffset)), 0);
      if (prevBytes.byteLength > safeOffset + incoming.byteLength) {
        nextBuf.set(
          prevBytes.subarray(safeOffset + incoming.byteLength),
          safeOffset + incoming.byteLength
        );
      }
    }
    nextBuf.set(incoming, safeOffset);
    await db.put('rawFilesFallback', {
      key,
      data: nextBuf.buffer,
      updatedAt: Date.now(),
    });
    return incoming.byteLength;
  }

  async getFile(key: string): Promise<Blob | null> {
    const db = await getFolioDB();
    const row = await db.get('rawFilesFallback', key);
    return row ? new Blob([row.data]) : null;
  }

  async exists(key: string): Promise<boolean> {
    const db = await getFolioDB();
    const count = await db.count('rawFilesFallback', key);
    return count > 0;
  }

  async getSize(key: string): Promise<number> {
    const db = await getFolioDB();
    const row = await db.get('rawFilesFallback', key);
    return row?.data.byteLength ?? 0;
  }

  async deleteFile(key: string): Promise<void> {
    const db = await getFolioDB();
    await db.delete('rawFilesFallback', key);
  }

  async listKeys(): Promise<string[]> {
    const db = await getFolioDB();
    return db.getAllKeys('rawFilesFallback');
  }
}
