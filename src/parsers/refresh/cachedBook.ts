import { getPlatform } from '@/platform';
import { getBookMetadata, getPersistedProgressIndex } from '@/storage/db';
import { isSameCachedEdition } from '@/storage/replacement/commit';
import { findProgressTextEncoding } from '@/sync/bookIdentity';
import type { BookMetadata } from '@/types/book';
import { BookParseError } from '../import/bookParseError';
import { reparseCachedBook } from './reparse';
import { inspectChapters } from './chapters';
import { decideRefresh, hasNewerParserOutput } from './decision';

interface RefreshOptions {
  repairChapter?: number;
  beforeRefresh?: (book: BookMetadata) => Promise<boolean | void>;
  onAttempt?: (book: BookMetadata) => void;
  onFailure?: (error: BookParseError) => void;
}

const inFlight = new Map<string, { edition: BookMetadata; work: Promise<BookMetadata> }>();

async function hasNewTextChoice(book: BookMetadata) {
  if (book.format !== 'txt') return false;
  const choice = findProgressTextEncoding(
    await getPersistedProgressIndex(),
    book.contentHash,
    book.textEncodingFingerprint
  );
  return Boolean(choice && choice.textEncodingUpdatedAt > (book.textEncodingUpdatedAt ?? 0));
}

export async function ensureLatestParserVersion(
  caller: BookMetadata,
  options: RefreshOptions = {}
): Promise<BookMetadata> {
  const { pathHash, fileName } = caller;
  let book = await readBook(pathHash, fileName);
  if (hasNewerParserOutput(book)) return book;
  const [chapters, textChoice] = await Promise.all([
    inspectChapters(book, isSameCachedEdition(caller, book) ? options.repairChapter : undefined),
    hasNewTextChoice(book),
  ]);
  const action = decideRefresh(book, { repair: chapters.repair, textChoice });
  if (!action) return readBook(pathHash, fileName);
  try {
    const proceed = await options.beforeRefresh?.(book);
    const latest = await readBook(pathHash, fileName);
    if (!isSameCachedEdition(book, latest)) return latest;
    if (proceed === false) {
      if (!chapters.readable) throw new Error('Cached chapter unavailable');
      return latest;
    }
    book = latest;
    options.onAttempt?.(book);
    await refreshOnce(book, async () => {
      if (!latest.opfsKey || !(await getPlatform().fileStore.exists(latest.opfsKey))) {
        if (chapters.repair) throw new Error('Source no longer cached');
        return latest;
      }
      if (action === 'outline') {
        const { migrateDjvuV5Outline } = await import('../fixedPage/djvuMigration');
        return migrateDjvuV5Outline(latest);
      }
      return reparseCachedBook(latest, false);
    });
    return readBook(pathHash, fileName);
  } catch (error) {
    const retained = await getBookMetadata(pathHash);
    if (!retained) return removed(fileName);
    if (!isSameCachedEdition(book, retained)) return retained;
    if (!options.onFailure) throw error;
    const failure = new BookParseError(fileName, error);
    if (!chapters.readable) throw failure;
    options.onFailure(failure);
    return retained;
  }
}

async function readBook(pathHash: string, fileName: string) {
  return (await getBookMetadata(pathHash)) ?? removed(fileName);
}

function removed(fileName: string): never {
  throw new BookParseError(fileName, 'Cached book removed');
}

async function refreshOnce(edition: BookMetadata, run: () => Promise<BookMetadata>) {
  const pending = inFlight.get(edition.pathHash);
  if (pending && isSameCachedEdition(edition, pending.edition)) return pending.work;
  const work = run();
  inFlight.set(edition.pathHash, { edition, work });
  try {
    return await work;
  } finally {
    if (inFlight.get(edition.pathHash)?.work === work) inFlight.delete(edition.pathHash);
  }
}
