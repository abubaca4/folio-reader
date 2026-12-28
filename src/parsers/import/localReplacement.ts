import type { LocalFileStore } from '@/platform/types';
import { getBookState } from '@/storage/db';
import { beginStage } from '@/storage/replacement/stage';
import { commitBookReplacement, guardDjvuReplacement } from '@/storage/replacement/commit';
import { findProgressTextEncoding } from '@/sync/bookIdentity';
import type { BookMetadata } from '@/types/book';
import { forgetPdfPassword, recallPdfPassword, rememberPdfPassword } from '../pdfPassword';
import type { IngestRequest } from './ingestRequest';

function preserveSource(metadata: BookMetadata, existing: BookMetadata) {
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

export async function beginLocalReplacement(
  req: IngestRequest,
  store: LocalFileStore,
  existing: BookMetadata | undefined,
  target: Pick<BookMetadata, 'pathHash' | 'relativePath' | 'format'>
) {
  const expected = await getBookState(target.pathHash);
  const stage = await beginStage(store, target, {
    fileName: req.fileName,
    borrowedKey: req.opfsKey,
  });
  return {
    ...stage,
    async discard() {
      if (target.format === 'pdf') forgetPdfPassword(stage.pathHash);
      await stage.discard();
    },
    async publish(parsed: BookMetadata, blob: Blob) {
      const missingDjvuSource = await guardDjvuReplacement(existing, parsed, store);
      const next = await prepareState(existing, parsed, expected, blob);
      const result = await commitBookReplacement(
        existing ?? { ...parsed, ...target },
        parsed,
        preserveSource,
        req.signal,
        !existing,
        {
          missingDjvuSource,
          expected,
          next,
          validateIndex:
            parsed.format !== 'txt'
              ? undefined
              : (entries) => {
                  const saved = findProgressTextEncoding(
                    entries,
                    parsed.contentHash,
                    parsed.textEncodingFingerprint
                  );
                  if (!saved) return true;
                  const time = parsed.textEncodingUpdatedAt ?? 0;
                  return (
                    saved.textEncodingUpdatedAt < time ||
                    (saved.textEncodingUpdatedAt === time &&
                      saved.textEncoding === parsed.textEncoding)
                  );
                },
        }
      );
      stage.release();
      if (target.format === 'pdf') {
        const password = recallPdfPassword(stage.pathHash);
        if (password !== undefined) rememberPdfPassword(target.pathHash, password);
        forgetPdfPassword(stage.pathHash);
      }
      if (result.releasedKey) await store.deleteFile(result.releasedKey).catch(() => {});
      return result.metadata;
    },
  };
}

function docxChapterWeightsChanged(existing: BookMetadata, parsed: BookMetadata) {
  return (
    existing.format === 'docx' &&
    parsed.format === 'docx' &&
    (parsed.parserVersion ?? 0) > (existing.parserVersion ?? 0) &&
    Boolean(parsed.opfsKey) &&
    parsed.opfsKey === existing.opfsKey &&
    parsed.archiveInnerPath === existing.archiveInnerPath &&
    JSON.stringify(parsed.chapterWeights) !== JSON.stringify(existing.chapterWeights)
  );
}

async function prepareState(
  existing: BookMetadata | undefined,
  parsed: BookMetadata,
  expected: Awaited<ReturnType<typeof getBookState>>,
  blob: Blob
) {
  const same =
    existing &&
    existing.contentHash === parsed.contentHash &&
    existing.textEncodingFingerprint === parsed.textEncodingFingerprint;
  let next = expected;
  if (
    parsed.format === 'txt' &&
    expected &&
    same &&
    existing.textEncoding !== parsed.textEncoding
  ) {
    const { remapTextAnchors } = await import('../txt/textEncodingAnchors');
    next = await remapTextAnchors(blob, existing, parsed, structuredClone(expected));
  }
  if (
    existing &&
    expected &&
    (existing.chapterCount !== parsed.chapterCount ||
      JSON.stringify(existing.chapterIds ?? existing.spineHrefs) !==
        JSON.stringify(parsed.chapterIds ?? parsed.spineHrefs) ||
      docxChapterWeightsChanged(existing, parsed)) &&
    next === expected
  ) {
    const { prepareReplacementState } = await import('@/sync/replacement/positions');
    next = await prepareReplacementState(existing, parsed, expected);
  }

  return next;
}
