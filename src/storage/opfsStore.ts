import type { LocalFileStore } from '@/platform/types';

const OPFS_DIR_NAME = 'folio-books';

/**
 * Normalizes any logical key (e.g. pathHash or safe identifier) into a valid
 * single-level OPFS filename across Windows/Android/Firefox/Chromium.
 */
export function sanitizeOpfsKey(key: string): string {
  const cleaned = key.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 120);
  return cleaned || 'book_file';
}

export function isOpfsSupported(): boolean {
  return (
    typeof navigator !== 'undefined' &&
    typeof navigator.storage !== 'undefined' &&
    typeof navigator.storage.getDirectory === 'function'
  );
}

/**
 * OPFS-backed binary store with streaming writes (`FileSystemWritableFileStream`)
 * so large books (e.g., 275–700 MB EPUBs) never buffer in the JS heap.
 * Falls back to an optional callback store (e.g. IndexedDB) if OPFS is unavailable.
 */
export class OPFSFileStore implements LocalFileStore {
  private dirPromise: Promise<FileSystemDirectoryHandle> | null = null;
  private readonly fallback?: LocalFileStore;

  constructor(fallback?: LocalFileStore) {
    this.fallback = fallback;
  }

  private async getDirectory(): Promise<FileSystemDirectoryHandle> {
    if (!this.dirPromise) {
      this.dirPromise = (async () => {
        const root = await navigator.storage.getDirectory();
        return root.getDirectoryHandle(OPFS_DIR_NAME, { create: true });
      })();
    }
    return this.dirPromise;
  }

  private async resolveDirAndFile(
    key: string,
    create: boolean
  ): Promise<{ dir: FileSystemDirectoryHandle; fileName: string }> {
    const rootDir = await this.getDirectory();
    const parts = key.split('/').filter(Boolean);
    if (parts.length > 1) {
      let current = rootDir;
      for (let i = 0; i < parts.length - 1; i++) {
        current = await current.getDirectoryHandle(sanitizeOpfsKey(parts[i]!), { create });
      }
      return {
        dir: current,
        fileName: sanitizeOpfsKey(parts[parts.length - 1]!),
      };
    }
    return {
      dir: rootDir,
      fileName: sanitizeOpfsKey(key),
    };
  }

  async writeFromStream(
    key: string,
    stream: ReadableStream<Uint8Array>,
    onProgress?: (bytesWritten: number) => void
  ): Promise<number> {
    if (!isOpfsSupported()) {
      if (this.fallback) {
        return this.fallback.writeFromStream(key, stream, onProgress);
      }
      throw new Error('OPFS is not supported and no fallback store is configured');
    }

    const { dir, fileName } = await this.resolveDirAndFile(key, true);
    const handle = await dir.getFileHandle(fileName, { create: true });

    if (typeof handle.createWritable !== 'function') {
      if (this.fallback) {
        return this.fallback.writeFromStream(key, stream, onProgress);
      }
      throw new Error('FileSystemFileHandle.createWritable is unavailable');
    }

    const writable = await handle.createWritable();
    const reader = stream.getReader();
    let totalBytes = 0;

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value && value.byteLength > 0) {
          const copy = new Uint8Array(value.byteLength);
          copy.set(value);
          await writable.write(copy.buffer);
          totalBytes += value.byteLength;
          onProgress?.(totalBytes);
        }
      }
      await writable.close();
      return totalBytes;
    } catch (err) {
      try {
        await writable.abort();
      } catch {
        // Ignore abort errors during cleanup.
      }
      throw err;
    } finally {
      reader.releaseLock();
    }
  }

  async writeChunkAtOffset(
    key: string,
    offset: number,
    data: Uint8Array | ReadableStream<Uint8Array>,
    options?: { truncate?: boolean; onChunkBytes?: (deltaBytes: number) => void }
  ): Promise<number> {
    if (!isOpfsSupported()) {
      if (this.fallback?.writeChunkAtOffset) {
        return this.fallback.writeChunkAtOffset(key, offset, data, options);
      }
      throw new Error('OPFS is not supported and no fallback store is configured');
    }

    const { dir, fileName } = await this.resolveDirAndFile(key, true);
    const handle = await dir.getFileHandle(fileName, { create: true });
    if (typeof handle.createWritable !== 'function') {
      if (this.fallback?.writeChunkAtOffset) {
        return this.fallback.writeChunkAtOffset(key, offset, data, options);
      }
      throw new Error('FileSystemFileHandle.createWritable is unavailable');
    }

    const safeOffset = options?.truncate ? 0 : Math.max(0, offset);
    const writable = await handle.createWritable(
      safeOffset > 0 ? { keepExistingData: true } : undefined
    );
    let written = 0;
    try {
      if (safeOffset > 0) {
        await writable.seek(safeOffset);
      }
      if (data instanceof Uint8Array) {
        if (data.byteLength > 0) {
          const copy = new Uint8Array(data.byteLength);
          copy.set(data);
          await writable.write(copy.buffer);
          written += data.byteLength;
          options?.onChunkBytes?.(data.byteLength);
        }
      } else {
        const reader = data.getReader();
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (value && value.byteLength > 0) {
              const copy = new Uint8Array(value.byteLength);
              copy.set(value);
              await writable.write(copy.buffer);
              written += value.byteLength;
              options?.onChunkBytes?.(value.byteLength);
            }
          }
        } finally {
          reader.releaseLock();
        }
      }
      await writable.close();
      return written;
    } catch (err) {
      try {
        await writable.abort();
      } catch {
        // Ignore abort errors.
      }
      throw err;
    }
  }

  async writeBytes(key: string, data: Uint8Array): Promise<void> {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(data);
        controller.close();
      },
    });
    await this.writeFromStream(key, stream);
  }

  async getFile(key: string): Promise<Blob | null> {
    if (!isOpfsSupported()) {
      return this.fallback ? this.fallback.getFile(key) : null;
    }
    try {
      const { dir, fileName } = await this.resolveDirAndFile(key, false);
      const handle = await dir.getFileHandle(fileName);
      return await handle.getFile();
    } catch (err) {
      if (isNotFoundError(err)) {
        return this.fallback ? this.fallback.getFile(key) : null;
      }
      throw err;
    }
  }

  async exists(key: string): Promise<boolean> {
    const file = await this.getFile(key);
    return file !== null;
  }

  async getSize(key: string): Promise<number> {
    const file = await this.getFile(key);
    return file ? file.size : 0;
  }

  async deleteFile(key: string): Promise<void> {
    if (!isOpfsSupported()) {
      if (this.fallback) {
        await this.fallback.deleteFile(key);
      }
      return;
    }
    try {
      const { dir, fileName } = await this.resolveDirAndFile(key, false);
      await dir.removeEntry(fileName);
    } catch (err) {
      if (!isNotFoundError(err)) {
        throw err;
      }
    }
    if (this.fallback) {
      await this.fallback.deleteFile(key);
    }
  }

  async listKeys(): Promise<string[]> {
    if (!isOpfsSupported()) {
      return this.fallback ? this.fallback.listKeys() : [];
    }
    const dir = await this.getDirectory();
    const keys: string[] = [];
    const iterable = dir as unknown as AsyncIterable<[string, FileSystemHandle]>;
    if (typeof iterable[Symbol.asyncIterator] === 'function') {
      for await (const [name, handle] of iterable) {
        if (handle.kind === 'file') {
          keys.push(name);
        } else if (handle.kind === 'directory' && name === 'downloads') {
          const subDir = handle as unknown as AsyncIterable<[string, FileSystemHandle]>;
          if (typeof subDir[Symbol.asyncIterator] === 'function') {
            for await (const [subName, subHandle] of subDir) {
              if (subHandle.kind === 'file') {
                keys.push(`downloads/${subName}`);
              }
            }
          }
        }
      }
    }
    return keys;
  }
}

function isNotFoundError(err: unknown): boolean {
  return err instanceof DOMException && err.name === 'NotFoundError';
}
