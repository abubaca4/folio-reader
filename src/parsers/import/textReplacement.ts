import type { LocalFileStore } from '@/platform/types';
import { getBookState } from '@/storage/db';
import { beginStage } from '@/storage/replacement/stage';
import { commitBookReplacement } from '@/storage/replacement/commit';
import { findProgressTextEncoding } from '@/sync/bookIdentity';
import type { BookMetadata } from '@/types/book';
import type { IngestRequest } from '../ingestService';

export function preserveSource(metadata: BookMetadata, existing: BookMetadata) {
  return {
    ...metadata,
    sourceId: existing.sourceId,
    sourceUri: existing.sourceUri,
    contentHash: metadata.contentHash ?? existing.contentHash,
    providerHash: existing.providerHash,
    syncBookId: existing.syncBookId,
    remoteEtag: existing.remoteEtag,
    remoteRev: existing.remoteRev,
    remoteSize: existing.remoteSize,
    remoteMtime: existing.remoteMtime,
    remoteLastModified: existing.remoteLastModified,
  };
}

export async function beginTextReplacement(
  req: IngestRequest,
  store: LocalFileStore,
  existing: BookMetadata
) {
  const expected = await getBookState(existing.pathHash);
  const stage = await beginStage(store, existing, {
    fileName: existing.fileName,
    borrowedKey: req.opfsKey,
  });
  return {
    ...stage,
    async publish(parsed: BookMetadata, blob: Blob) {
      const same =
        existing.contentHash === parsed.contentHash &&
        existing.textEncodingFingerprint === parsed.textEncodingFingerprint;
      let next = expected;
      if (expected && same && existing.textEncoding !== parsed.textEncoding) {
        const { remapTextAnchors } = await import('../textEncodingAnchors');
        next = await remapTextAnchors(blob, existing, parsed, structuredClone(expected));
      }
      const result = await commitBookReplacement(
        existing,
        parsed,
        preserveSource,
        req.signal,
        false,
        {
          expected,
          next,
          validateIndex(entries) {
            const saved = findProgressTextEncoding(
              entries,
              parsed.contentHash,
              parsed.textEncodingFingerprint
            );
            if (!saved) return true;
            const time = parsed.textEncodingUpdatedAt ?? 0;
            return (
              saved.textEncodingUpdatedAt < time ||
              (saved.textEncodingUpdatedAt === time && saved.textEncoding === parsed.textEncoding)
            );
          },
        }
      );
      stage.release();
      if (result.releasedKey) await store.deleteFile(result.releasedKey).catch(() => {});
      return result.metadata;
    },
  };
}
