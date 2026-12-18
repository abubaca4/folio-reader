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
import { deleteBookContentData } from '@/storage/db';
import type { BookMetadata, ZipCodepage } from '@/types/book';
import { computePathHash } from '@/utils/pathHash';
import { computeSampledContentHash } from './bookIdentity';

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
  const recover = <T>(operation: () => Promise<T>) =>
    batch
      ? operation()
      : cache.runWithQuotaRecovery(operation, { protectedPathHash: book.pathHash });
  const id = crypto.randomUUID();
  const originalOuterPath = book.relativePath.split('::')[0]!;
  const outerName =
    fileName ?? (book.archiveInnerPath ? originalOuterPath.split('/').pop()! : book.fileName);
  const relativePath = `staged-book/${id}/${outerName}`;
  const opfsKey = `raw_replacement_${id}_${outerName}`;
  let stageHash = await computePathHash(relativePath);
  let committed = false;
  const discard = async () => {
    if (committed) return;
    forgetPdfPassword(stageHash);
    await deleteBookContentData(stageHash).catch(() => {});
    await fileStore.deleteFile(opfsKey).catch(() => {});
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
            onProgress,
            staged: true,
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
      if (batch && pdfPasswordErrorCode(error)) throw new Error('ManualBookOpenRequired');
      if (
        (error instanceof DOMException && error.name === 'AbortError') ||
        (batch && isQuotaExceededError(error))
      )
        throw error;
      throw new BookParseError(outerName, error);
    }
    stageHash = metadata.pathHash;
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
        const password = recallPdfPassword(stageHash);
        if (password !== undefined) rememberPdfPassword(target.pathHash, password);
        forgetPdfPassword(stageHash);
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
