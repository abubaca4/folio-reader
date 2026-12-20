import type { ZipCodepage } from '@/types/book';
import { extractZipEntryBlob, inspectZipArchive } from './zipArchive';

export async function unpackEpub(
  blob: Blob,
  innerPath?: string,
  codepage?: ZipCodepage
): Promise<Blob | undefined> {
  if (!innerPath) return blob;
  const entries = await inspectZipArchive(blob, codepage);
  const inner = entries.find((entry) => entry.decodedPath === innerPath);
  if (inner) return extractZipEntryBlob(blob, inner.entryIndex);
}
