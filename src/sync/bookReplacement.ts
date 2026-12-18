import type { LocalFileStore } from '@/platform/types';
import { importBookFromOpfsFile } from '@/parsers/parserClient';
import { BookParseError } from '@/parsers/bookParseError';
import {
  forgetPdfPassword,
  pdfPasswordErrorCode,
  recallPdfPassword,
  rememberPdfPassword,
} from '@/parsers/pdfPassword';
import type { ParseProgress } from '@/parsers/registry';
import { CacheManager, isQuotaExceededError } from '@/storage/cacheManager';
import { loadDeviceSettings } from '@/storage/settingsStore';
import { commitBookReplacement } from '@/storage/replacement/commit';
import { beginStage, protectedOwners } from '@/storage/replacement/stage';
import type { BookMetadata, ZipCodepage } from '@/types/book';
import { computePathHash } from '@/utils/pathHash';
import { computeSampledContentHash } from './bookIdentity';

function parseFailure(error: unknown, outerName: string, batch?: boolean) {
  if (batch && pdfPasswordErrorCode(error)) return new Error('ManualBookOpenRequired');
  if (
    (error instanceof DOMException && error.name === 'AbortError') ||
    (batch && isQuotaExceededError(error))
  )
    return error;
  return new BookParseError(outerName, error);
}

export async function stageBookReplacement({
  book,
  fileStore,
  write,
  signal,
  reparse,
  fileName,
  zipCodepage,
  interactiveText,
  onProgress,
  createIfMissing,
  batch,
}: {
  book: BookMetadata;
  fileStore: LocalFileStore;
  write: (opfsKey: string) => Promise<unknown>;
  signal?: AbortSignal;
  reparse?: (target: BookMetadata) => Promise<BookMetadata>;
  fileName?: string;
  zipCodepage?: ZipCodepage;
  interactiveText?: boolean;
  onProgress?: (progress: ParseProgress) => void;
  createIfMissing?: boolean;
  batch?: boolean;
}) {
  const cache = new CacheManager(fileStore);
  const protectedPathHashes = await protectedOwners(book);
  const recover = <T>(operation: () => Promise<T>) =>
    batch ? operation() : cache.runWithQuotaRecovery(operation, { protectedPathHashes });
  const originalOuterPath = book.relativePath.split('::')[0]!;
  const outerName =
    fileName ?? (book.archiveInnerPath ? originalOuterPath.split('/').pop()! : book.fileName);
  const stage = await recover(() => beginStage(fileStore, book, { fileName: outerName }));
  const { relativePath, opfsKey, pathHash: stageHash } = stage;
  let committed = false;
  const discard = async () => {
    if (committed) return;
    forgetPdfPassword(stageHash);
    await stage.discard().catch(() => {});
  };
  try {
    // A resumable writer owns its own incomplete download and may throw.
    await recover(() => write(opfsKey));
    signal?.throwIfAborted();
    let metadata: BookMetadata;
    try {
      if (reparse) {
        metadata = await recover(() =>
          reparse({ ...book, pathHash: stageHash, relativePath, opfsKey })
        );
      } else {
        const result = await recover(() =>
          importBookFromOpfsFile({
            opfsKey,
            relativePath,
            fileName: outerName,
            signal,
            onProgress: (progress) =>
              onProgress?.({ ...progress, percent: Math.min(99, progress.percent) }),
            staged: true,
            stageHash,
            archiveInnerPath: book.archiveInnerPath,
            zipCodepage: zipCodepage ?? book.zipCodepage,
            interactive: !batch && (/\.pdf$/i.test(outerName) || interactiveText),
            requireSavedTextEncoding: batch,
            pdfPassword: recallPdfPassword(book.pathHash),
          })
        );
        if (result.kind !== 'book') {
          if (batch) throw new Error('ManualBookOpenRequired');
          throw new Error('Expected one book in replacement');
        }
        metadata = result.metadata;
      }
    } catch (error) {
      throw parseFailure(error, outerName, batch);
    }
    if (metadata.pathHash !== stageHash) throw Error('Unexpected stage identity');
    signal?.throwIfAborted();
    const parsedHash = reparse ? undefined : metadata.contentHash;
    const blob = parsedHash ? null : await fileStore.getFile(opfsKey);
    const contentHash =
      parsedHash ?? (blob ? await computeSampledContentHash(blob) : book.contentHash);
    return {
      metadata,
      contentHash,
      discard,
      async commit(update: (metadata: BookMetadata, current: BookMetadata) => BookMetadata) {
        let target = book;
        if (createIfMissing && metadata.archiveInnerPath) {
          const relativePath = `${originalOuterPath}::${metadata.archiveInnerPath}`;
          target = { ...book, relativePath, pathHash: await computePathHash(relativePath) };
        }
        const result = await recover(() =>
          commitBookReplacement(target, metadata, update, signal, createIfMissing)
        );
        committed = true;
        stage.release();
        finishStage(stageHash, target.pathHash, onProgress);
        if (result.releasedKey) await fileStore.deleteFile(result.releasedKey).catch(() => {});
        if (!batch)
          await cache
            .enforceSoftLimit(loadDeviceSettings().cacheLimitPreset, target.pathHash)
            .catch(() => {});
        return result.metadata;
      },
    };
  } catch (error) {
    await discard();
    throw error;
  }
}

function finishStage(
  stageHash: string,
  targetHash: string,
  onProgress?: (progress: ParseProgress) => void
) {
  try {
    onProgress?.({ stage: 'saving', percent: 100 });
  } catch {
    /* Publication has completed. */
  }
  const password = recallPdfPassword(stageHash);
  if (password !== undefined) rememberPdfPassword(targetHash, password);
  forgetPdfPassword(stageHash);
}
