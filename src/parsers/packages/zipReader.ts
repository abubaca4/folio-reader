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
