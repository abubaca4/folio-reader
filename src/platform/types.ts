export interface StorageEstimate {
  usage: number;
  quota: number;
  persisted: boolean;
}

/**
 * Platform-independent binary file storage (OPFS on Web, native FS on Tauri).
 */
export interface LocalFileStore {
  writeFromStream(
    key: string,
    stream: ReadableStream<Uint8Array>,
    onProgress?: (bytesWritten: number) => void
  ): Promise<number>;
  writeChunkAtOffset?(
    key: string,
    offset: number,
    data: Uint8Array | ReadableStream<Uint8Array>,
    options?: { truncate?: boolean; onChunkBytes?: (deltaBytes: number) => void }
  ): Promise<number>;
  writeBytes(key: string, data: Uint8Array): Promise<void>;
  getFile(key: string): Promise<Blob | null>;
  exists(key: string): Promise<boolean>;
  getSize(key: string): Promise<number>;
  deleteFile(key: string): Promise<void>;
  listKeys(): Promise<string[]>;
}

/**
 * Platform-independent compute helpers (WebCrypto/Streams on Web, Rust commands on Tauri).
 */
export interface HeavyComputeAdapter {
  sha256Hex(input: string | Uint8Array): Promise<string>;
  gzipCompress(data: Uint8Array): Promise<Uint8Array>;
  gzipDecompress(data: Uint8Array): Promise<Uint8Array>;
}

export interface PlatformAdapter {
  readonly isNative: boolean;
  readonly fileStore: LocalFileStore;
  readonly compute: HeavyComputeAdapter;
  estimateStorage(): Promise<StorageEstimate>;
  requestPersistence(): Promise<boolean>;
}
