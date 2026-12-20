import type { ParseJob } from '../core/abstractBookParser';
import type { EpubEntryLookup } from '../packages/epubEntries';
import { readZipEntryBlob } from '../packages/zipReader';
import { guessMimeFromPath } from './mime';
import type { EpubPackage } from './package';

function coverPath(book: EpubPackage) {
  for (const item of book.manifest.values()) {
    if (item.path && item.properties.includes('cover-image')) return item.path;
  }
  return book.coverId ? book.manifest.get(book.coverId)?.path : undefined;
}

export async function readCover(book: EpubPackage, findEntry: EpubEntryLookup, job: ParseJob) {
  const assetId = coverPath(book);
  if (!assetId) return;
  const entry = findEntry(assetId);
  if (!entry) return;
  const mimeType = guessMimeFromPath(assetId);
  const blob = await readZipEntryBlob(entry, mimeType);
  job.throwIfAborted();
  await job.writer.asset({ assetId, mimeType, blob });
  return assetId;
}
