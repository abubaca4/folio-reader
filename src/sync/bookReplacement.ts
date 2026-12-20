import type { LocalFileStore } from '@/platform/types';
import { importBookFromOpfsFile } from '@/parsers/import/client';
import { BookParseError } from '@/parsers/import/bookParseError';
import { hasNewerParserOutput } from '@/parsers/refresh/decision';
import { pdfPasswordErrorCode } from '@/parsers/fixedPage/pdfPasswordError';
import { forgetPdfPassword, movePdfPassword, recallPdfPassword } from '@/parsers/pdfPassword';
import { resolveChapterIndexForAnchor } from '@/reader/anchor';
import type { ParseProgress } from '@/parsers/registry';
import { CacheManager, isQuotaExceededError } from '@/storage/cacheManager';
import { loadDeviceSettings } from '@/storage/settingsStore';
import { getBookMetadata, getBookState, getFolioDB } from '@/storage/db';
import {
  commitBookReplacement,
  guardDjvuReplacement,
  isSameCachedEdition,
} from '@/storage/replacement/commit';
import { beginStage, protectedOwners } from '@/storage/replacement/stage';
import type { BookMetadata, BookStateRecord, ZipCodepage } from '@/types/book';
import { computePathHash } from '@/utils/pathHash';
import {
  computeSampledContentHash,
  findProgressTextEncoding,
  type ProgressIndexEntry,
} from './bookIdentity';
import { prepareReplacementState } from './replacement/positions';

type MetadataUpdate = (metadata: BookMetadata, current: BookMetadata) => BookMetadata;

function validateEncoding(parsed: BookMetadata, entries: ProgressIndexEntry[]) {
  const saved = findProgressTextEncoding(
    entries,
    parsed.contentHash,
    parsed.textEncodingFingerprint
  );
  const updatedAt = parsed.textEncodingUpdatedAt ?? 0;
  return (
    !saved ||
    saved.textEncodingUpdatedAt < updatedAt ||
    (saved.textEncodingUpdatedAt === updatedAt && saved.textEncoding === parsed.textEncoding)
  );
}

function parseFailure(error: unknown, outerName: string, batch?: boolean) {
  if (batch && pdfPasswordErrorCode(error)) return new Error('ManualBookOpenRequired');
  if (
    (error instanceof DOMException && error.name === 'AbortError') ||
    (batch && isQuotaExceededError(error))
  )
    return error;
  return new BookParseError(outerName, error);
}

interface ReplacementOptionsBase {
  book: BookMetadata;
  fileStore: LocalFileStore;
  signal?: AbortSignal;
  reparse?: (target: BookMetadata) => Promise<BookMetadata>;
  fileName?: string;
  zipCodepage?: ZipCodepage;
  interactiveText?: boolean;
  onProgress?: (progress: ParseProgress) => void;
  createIfMissing?: boolean;
  batch?: boolean;
  fallbackProgressEntry?: ProgressIndexEntry;
  now?: () => number;
  validateSource?: () => boolean;
  archiveInnerPath?: string;
  archiveEntryIndex?: number;
  allowArchiveDirectory?: boolean;
}

type ReplacementOptions = ReplacementOptionsBase &
  (
    | {
        write: (opfsKey: string, protectedPathHashes: readonly string[]) => Promise<unknown>;
        borrowedKey?: never;
      }
    | { borrowedKey: string; write?: never }
  );

type Stage = Awaited<ReturnType<typeof beginStage>>;
type QuotaRecovery = <T>(operation: () => Promise<T>) => Promise<T>;

async function parseStage(
  options: ReplacementOptions,
  stage: Stage,
  outerName: string,
  recover: QuotaRecovery
) {
  const { book, reparse, signal, onProgress, interactiveText, zipCodepage, batch } = options;
  const { pathHash: stageHash, relativePath, opfsKey } = stage;
  try {
    if (reparse) {
      const metadata = await recover(() =>
        reparse({ ...book, pathHash: stageHash, relativePath, opfsKey })
      );
      return { kind: 'book' as const, metadata };
    }
    return await recover(() =>
      importBookFromOpfsFile({
        opfsKey,
        relativePath,
        fileName: outerName,
        signal,
        onProgress: (progress) =>
          onProgress?.({ ...progress, percent: Math.min(99, progress.percent) }),
        staged: true,
        stageHash,
        archiveInnerPath: options.archiveInnerPath ?? book.archiveInnerPath,
        requireExactArchiveMember: Boolean(options.archiveInnerPath),
        archiveEntryIndex: options.archiveEntryIndex,
        zipCodepage: zipCodepage ?? book.zipCodepage,
        interactive: !batch && (/\.pdf$/i.test(outerName) || interactiveText),
        requireSavedTextEncoding: batch,
        pdfPassword: recallPdfPassword(book.pathHash),
      })
    );
  } catch (error) {
    throw parseFailure(error, outerName, batch);
  }
}

export async function stageBookReplacement(options: ReplacementOptions) {
  const staged = await stageCloudBook(options);
  if (staged.kind !== 'book') throw new Error('Unexpected archive directory');
  return staged;
}

async function assertReplacementTarget(options: ReplacementOptions) {
  if (options.createIfMissing) return;
  const current = await getBookMetadata(options.book.pathHash);
  if (!isSameCachedEdition(options.book, current) || hasNewerParserOutput(current))
    throw new DOMException('Cached book changed', 'AbortError');
}

export async function stageCloudBook(options: ReplacementOptions) {
  const { book, fileStore, write, signal, fileName, batch, validateSource } = options;
  await assertReplacementTarget(options);
  const expected = await getBookState(book.pathHash);
  const cache = new CacheManager(fileStore);
  const protectedPathHashes = await protectedOwners(book);
  const recover = <T>(operation: () => Promise<T>) =>
    batch ? operation() : cache.runWithQuotaRecovery(operation, { protectedPathHashes });
  const originalOuterPath = book.relativePath.split('::')[0]!;
  const outerName =
    fileName ?? (book.archiveInnerPath ? originalOuterPath.split('/').pop()! : book.fileName);
  const stage = await recover(() =>
    beginStage(fileStore, book, { fileName: outerName, borrowedKey: options.borrowedKey })
  );
  const { opfsKey, pathHash: stageHash } = stage;
  let committed = false;
  const discard = async () => {
    if (committed) return;
    forgetPdfPassword(stageHash);
    await stage.discard().catch(() => {});
  };
  try {
    // A resumable writer owns its own incomplete download and may throw.
    await recover(() => {
      assertSource(validateSource);
      signal?.throwIfAborted();
      return write?.(opfsKey, protectedPathHashes) ?? Promise.resolve();
    });
    assertSource(validateSource);
    signal?.throwIfAborted();
    await assertReplacementTarget(options);
    const parsed = await parseStage(options, stage, outerName, recover);
    if (parsed.kind === 'archive-directory') {
      signal?.throwIfAborted();
      if (!options.allowArchiveDirectory)
        throw new BookParseError(
          outerName,
          new Error(batch ? 'ManualBookOpenRequired' : 'Expected one book in replacement')
        );
      assertSource(validateSource);
      await (await getFolioDB()).delete('books', stageHash);
      stage.release();
      return { ...parsed, archivePath: originalOuterPath };
    }
    const { metadata } = parsed;
    if (metadata.pathHash !== stageHash) throw Error('Unexpected stage identity');
    signal?.throwIfAborted();
    const missingDjvuSource = await guardDjvuReplacement(
      options.createIfMissing ? undefined : book,
      metadata,
      fileStore
    );
    const contentHash = await hashStage(options, metadata, opfsKey);
    return {
      kind: 'book' as const,
      metadata,
      contentHash,
      discard,
      commit: bindPublication(options, {
        stage,
        cache,
        recover,
        expected,
        metadata,
        missingDjvuSource,
        contentHash,
        protectedPathHashes,
        published: () => {
          committed = true;
        },
      }),
    };
  } catch (error) {
    await discard();
    throw error;
  }
}

async function hashStage(options: ReplacementOptions, metadata: BookMetadata, opfsKey: string) {
  if (!options.reparse && metadata.contentHash) return metadata.contentHash;
  const blob = await options.fileStore.getFile(opfsKey);
  return blob ? computeSampledContentHash(blob) : options.book.contentHash;
}

function bindPublication(
  {
    book,
    fileStore,
    signal,
    onProgress,
    createIfMissing,
    batch,
    archiveInnerPath,
    fallbackProgressEntry,
    now = Date.now,
    validateSource,
  }: ReplacementOptions,
  {
    stage,
    cache,
    recover,
    expected,
    metadata,
    missingDjvuSource,
    contentHash,
    protectedPathHashes,
    published,
  }: {
    stage: Stage;
    cache: CacheManager;
    recover: QuotaRecovery;
    expected?: BookStateRecord;
    metadata: BookMetadata;
    missingDjvuSource: boolean;
    contentHash?: string;
    protectedPathHashes: readonly string[];
    published: () => void;
  }
) {
  const stageHash = stage.pathHash;
  return async (update: MetadataUpdate, initialHistory?: ProgressIndexEntry) => {
    let target = book;
    if (createIfMissing && metadata.archiveInnerPath && !archiveInnerPath) {
      const relativePath = `${book.relativePath.split('::')[0]}::${metadata.archiveInnerPath}`;
      target = { ...book, relativePath, pathHash: await computePathHash(relativePath) };
    }
    const parsed = { ...metadata, contentHash };
    const targetState =
      target.pathHash === book.pathHash ? expected : await getBookState(target.pathHash);
    const fallback = stateFromHistory(target.pathHash, initialHistory ?? fallbackProgressEntry);
    const next = await prepareState({
      book,
      parsed,
      expected: targetState,
      fallback,
      initialHistory,
      now,
    });
    const state = next && { ...next, pathHash: target.pathHash };
    const history = book.cachedWithoutReading || batch ? initialHistory : undefined;
    const result = await recover(() =>
      commitBookReplacement(
        target,
        parsed,
        (candidate, current) => {
          assertSource(validateSource);
          return update(candidate, current);
        },
        signal,
        createIfMissing,
        {
          missingDjvuSource,
          expected: targetState,
          next: state,
          validateIndex: validateDownloadIndex(parsed, history),
        }
      )
    );
    published();
    stage.release();
    if (metadata.format === 'pdf')
      await publishStagePassword(stageHash, result.metadata).catch(() =>
        forgetPdfPassword(stageHash)
      );
    notifyPublished(onProgress);
    if (result.releasedKey) await fileStore.deleteFile(result.releasedKey).catch(() => {});
    if (!batch)
      await cache
        .enforceSoftLimit(
          loadDeviceSettings().cacheLimitPreset,
          target.pathHash,
          protectedPathHashes
        )
        .catch(() => {});
    return { metadata: result.metadata, state };
  };
}

function validateDownloadIndex(parsed: BookMetadata, history?: ProgressIndexEntry) {
  if (!history && parsed.format !== 'txt') return;
  const expected = JSON.stringify(history);
  return (entries: ProgressIndexEntry[]) =>
    (!history ||
      JSON.stringify(entries.find((entry) => entry.bookId === history.bookId)) === expected) &&
    (parsed.format !== 'txt' || validateEncoding(parsed, entries));
}

function assertSource(validateSource?: () => boolean) {
  if (validateSource?.() === false) throw new DOMException('Cloud account changed', 'AbortError');
}

function stateFromHistory(
  pathHash: string,
  entry?: ProgressIndexEntry
): BookStateRecord | undefined {
  if (!entry) return;
  return {
    pathHash,
    updatedAt: entry.stateUpdatedAt ?? entry.t,
    percent: entry.p,
    anchor: entry.anchor,
    bookmarks: entry.bookmarks,
    bookmarkTombstones: entry.bookmarkTombstones,
    syncBookId: entry.bookId,
    perBookOverrides: entry.perBookOverrides,
    positionContentHash: entry.contentHash,
  };
}

async function prepareState({
  book,
  parsed,
  expected,
  fallback,
  initialHistory,
  now,
}: {
  book: BookMetadata;
  parsed: BookMetadata;
  expected?: BookStateRecord;
  fallback?: BookStateRecord;
  initialHistory?: ProgressIndexEntry;
  now: () => number;
}) {
  if (!initialHistory) return prepareReplacementState(book, parsed, expected ?? fallback, now());
  if (!fallback || (expected && expected.updatedAt >= fallback.updatedAt)) return expected;
  if (fallback.anchor)
    fallback.anchor = {
      ...fallback.anchor,
      chapterIndex: resolveChapterIndexForAnchor(parsed, fallback.anchor),
    };
  delete fallback.positionContentHash;
  return fallback;
}

function notifyPublished(onProgress?: (progress: ParseProgress) => void) {
  try {
    onProgress?.({ stage: 'saving', percent: 100 });
  } catch {
    /* Publication has completed. */
  }
}

async function publishStagePassword(stageHash: string, metadata: BookMetadata) {
  const tx = (await getFolioDB()).transaction('books');
  const live = await tx.store.get(metadata.pathHash);
  if (isSameCachedEdition(metadata, live)) movePdfPassword(stageHash, metadata.pathHash);
  else forgetPdfPassword(stageHash);
  await tx.done;
}
