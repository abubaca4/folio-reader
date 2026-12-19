import type { AssetRecord, BookMetadata, ChapterRecord, FootnoteRecord } from '@/types/book';
import { hasNewerParserOutput } from '@/parsers/refresh/decision';
import { getFolioDB, prepareAsset } from '../db';

export type CachedEdition = Pick<
  BookMetadata,
  | 'pathHash'
  | 'opfsKey'
  | 'cacheGeneration'
  | 'parserVersion'
  | 'contentHash'
  | 'archiveInnerPath'
  | 'addedAt'
>;

type DeferredWrite = { asset: AssetRecord } | { chapter: ChapterRecord; notes: FootnoteRecord[] };

export async function publishDeferred(edition: CachedEdition, write: DeferredWrite) {
  const asset = 'asset' in write ? await prepareAsset(write.asset) : undefined;
  const db = await getFolioDB();
  const tx = db.transaction(['books', 'chapters', 'footnotes', 'assets'], 'readwrite');
  try {
    const current = await tx.objectStore('books').get(edition.pathHash);
    if (
      !current ||
      hasNewerParserOutput(current) ||
      current.cacheGeneration !== edition.cacheGeneration ||
      current.parserVersion !== edition.parserVersion ||
      current.opfsKey !== edition.opfsKey ||
      current.contentHash !== edition.contentHash ||
      current.archiveInnerPath !== edition.archiveInnerPath ||
      current.addedAt !== edition.addedAt
    )
      throw new DOMException('Cached edition changed', 'AbortError');
    if ('chapter' in write) {
      for (const note of write.notes) await tx.objectStore('footnotes').put(note);
      await tx.objectStore('chapters').put(write.chapter);
    } else if (asset) await tx.objectStore('assets').put(asset);
    await tx.done;
  } catch (error) {
    try {
      tx.abort();
    } catch {
      /* already aborted */
    }
    await tx.done.catch(() => {});
    throw error;
  }
}
