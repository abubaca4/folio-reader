import {
  BlobReader,
  BlobWriter,
  configure,
  type FileEntry,
  type Reader,
  ZipReader,
} from '@zip.js/zip.js';

let configured = false;

/** Keep the reader open only while the caller is consuming its entries. */
export async function withZipReader<T>(
  source: Blob | Reader<unknown>,
  read: (reader: ZipReader<unknown>) => Promise<T>
): Promise<T> {
  if (!configured) {
    // Parsers already run in workers or use the direct fallback.
    configure({ useWebWorkers: false });
    configured = true;
  }
  const input = 'readUint8Array' in source ? source : new BlobReader(source);
  const reader = new ZipReader(input, {
    useWebWorkers: false,
  });
  try {
    return await read(reader);
  } finally {
    await reader.close();
  }
}

export function readZipEntryBlob(
  entry: FileEntry,
  mimeType?: string,
  signal?: AbortSignal
): Promise<Blob> {
  return entry.getData(new BlobWriter(mimeType), { signal });
}

interface ZipEntryStreamOptions {
  maxBytes: number;
  tooLarge: string;
  signal?: AbortSignal;
  write: (bytes: Uint8Array) => void | Promise<void>;
}

export async function streamZipEntry(
  entry: FileEntry,
  { maxBytes, tooLarge, signal, write }: ZipEntryStreamOptions
): Promise<void> {
  signal?.throwIfAborted();
  if (entry.uncompressedSize > maxBytes) throw new Error(tooLarge);
  let size = 0;
  await entry.getData(
    new WritableStream<Uint8Array>({
      write(bytes) {
        signal?.throwIfAborted();
        size += bytes.byteLength;
        if (size > maxBytes) throw new Error(tooLarge);
        return write(bytes);
      },
    }),
    { signal }
  );
  signal?.throwIfAborted();
}
