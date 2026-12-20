import type { ZipCodepage } from '@/types/book';
import { extractZipEntryBlob, inspectZipArchive } from './zipArchive';

export async function unpackEpub(
  blob: Blob,
  innerPath?: string,
  codepage?: ZipCodepage,
  signal?: AbortSignal
): Promise<Blob | undefined> {
  signal?.throwIfAborted();
  if (!innerPath) return blob;
  const entries = await inspectZipArchive(blob, codepage);
  signal?.throwIfAborted();
  const inner = entries.find((entry) => entry.decodedPath === innerPath);
  if (inner) return extractZipEntryBlob(blob, inner.entryIndex, signal);
}
