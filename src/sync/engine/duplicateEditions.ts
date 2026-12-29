import type { LocalFileStore } from '@/platform/types';
import { getBookState, getFolioDB, listBooks } from '@/storage/db';
import { CacheManager } from '@/storage/cacheManager';
import type { BookSourceProvider } from '@/storage/providers';
import { forgetPdfPassword } from '@/parsers/pdfPassword';
import type { BookMetadata, BookStateRecord, ReadingAnchor } from '@/types/book';
import type { ProgressIndexEntry } from '../bookIdentity';
import { mergeBookmarks } from '../conflictResolution';
import { createHistoryAccountResolver, historyArchiveMember } from '../historySource';
import {
  extractCleanRemotePath,
  findEditionAnchor,
  getProviderTypeFromSourceId,
  isNewerBookEdition,
  recalculateBookStateAfterReplace,
} from '../localHistory';

interface DuplicateEditionOptions {
  getFileStore: () => LocalFileStore;
  getBookSourceProviders: () => BookSourceProvider[] | undefined;
  now: () => number;
}

/**
 * Absorbs duplicate local records of one cloud book: when several cached
 * records share a `syncBookId` and canonical path (e.g. cached under a
 * legacy and a host-qualified WebDAV identity), and one winner record
 * already carries the edition whose hash the received index entry has
 * (its transition to the saved position therefore already happened),
 * merge the losers' pin flag and bookmarks into the winner and delete
 * the loser records/payloads. The shared index entry is deliberately
 * left untouched — no tombstone — so other devices are unaffected.
 * Losers whose anchor chapter does not resolve in the winner, or whose
 * state is fresher than the winner's, are kept for a later cycle.
 */
export async function absorbDuplicateLocalBooks(
  remoteEntries: ProgressIndexEntry[],
  previousStates: Map<string, BookStateRecord>,
  options: DuplicateEditionOptions
): Promise<number> {
  const entryById = new Map(remoteEntries.map((e) => [e.bookId, e]));
  const books = await listBooks().catch(() => [] as BookMetadata[]);
  const account = createHistoryAccountResolver(
    [...books, ...remoteEntries],
    options.getBookSourceProviders()
  );
  const groups = groupCachedEditions(books);
  let absorbed = 0;
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    const entry = entryById.get(group[0]!.syncBookId!);
    if (!entry?.contentHash) continue;
    const winner = await findWinningEdition(group, entry, previousStates, options.getFileStore);
    if (!winner) continue;
    for (const loser of group) {
      if (loser.pathHash === winner.pathHash) continue;
      const prepared = await prepareEditionMerge(
        winner,
        loser,
        previousStates,
        account,
        options.now
      );
      if (!prepared) continue;
      const committed = await new CacheManager(options.getFileStore()).runWithQuotaRecovery(
        () => commitDuplicateEdition(winner, loser, prepared, options.getFileStore),
        { protectedPathHashes: [winner.pathHash, loser.pathHash] }
      );
      if (!committed) continue;
      absorbed++;
    }
  }
  return absorbed;
}

function groupCachedEditions(books: BookMetadata[]) {
  const groups = new Map<string, BookMetadata[]>();
  for (const book of books) {
    if (!book.syncBookId || !book.sourceId) continue;
    const key = `${book.syncBookId}|${getProviderTypeFromSourceId(book.sourceId) ?? ''}:${extractCleanRemotePath(book).split('::')[0]}::${historyArchiveMember(book) ?? ''}`;
    const group = groups.get(key);
    if (group) group.push(book);
    else groups.set(key, [book]);
  }
  return groups;
}

async function findWinningEdition(
  group: BookMetadata[],
  entry: ProgressIndexEntry,
  previousStates: Map<string, BookStateRecord>,
  getFileStore: () => LocalFileStore
) {
  let winner = group.find((b) => b.contentHash?.toLowerCase() === entry.contentHash.toLowerCase());
  if (!winner?.opfsKey) return;
  for (const copy of group) {
    if (
      copy !== winner &&
      copy.opfsKey &&
      (await isNewerBookEdition(winner, copy, previousStates.get(winner.pathHash))) &&
      (await getFileStore().exists(copy.opfsKey))
    )
      winner = copy;
  }
  if (winner.opfsKey && (await getFileStore().exists(winner.opfsKey))) return winner;
}

async function prepareEditionMerge(
  winner: BookMetadata,
  loser: BookMetadata,
  previousStates: Map<string, BookStateRecord>,
  account: ReturnType<typeof createHistoryAccountResolver>,
  now: () => number
) {
  const [winnerState, loserState] = await Promise.all([
    getBookState(winner.pathHash),
    getBookState(loser.pathHash),
  ]);
  if (loserState && loserState.updatedAt > (winnerState?.updatedAt ?? winner.lastOpenedAt)) return;
  // Both records can already have the same merged anchor. Check the original
  // position against the actual winning text, including renamed chapters.
  const original = previousStates.get(loser.pathHash) ?? loserState;
  const anchor = original?.anchor;
  const eligible = await checkEditionCompatibility(winner, loser, anchor, account);
  if (!eligible) return;
  const { hit } = eligible;
  let base = winnerState ?? loserState;
  if (base && hit && sameAnchorContext(base.anchor, anchor)) {
    base = recalculateBookStateAfterReplace(
      loser,
      winner,
      { ...base, positionContentHash: undefined },
      now(),
      [hit]
    );
  }
  const mergedState = base && {
    ...base,
    pathHash: winner.pathHash,
    ...mergeBookmarks(winnerState ?? {}, loserState ?? {}),
  };
  return { winnerState, loserState, mergedState };
}

async function checkEditionCompatibility(
  winner: BookMetadata,
  loser: BookMetadata,
  anchor: ReadingAnchor | undefined,
  account: ReturnType<typeof createHistoryAccountResolver>
) {
  const identical = !!winner.contentHash && winner.contentHash === loser.contentHash;
  const sameAccount = account(winner.sourceUri) === account(loser.sourceUri);
  const hit = !identical && anchor ? await findEditionAnchor(winner, anchor) : undefined;
  if (!identical && !sameAccount && !hit) return undefined;
  if (!identical && anchor && !hit) {
    const ids = winner.chapterIds ?? winner.spineHrefs;
    if (
      !ids?.includes(anchor.chapterId) ||
      (anchor.contextBefore + anchor.contextAfter).trim().length >= 8
    )
      return undefined;
  }
  return { hit };
}

function sameAnchorContext(a?: ReadingAnchor, b?: ReadingAnchor): boolean {
  return !!a && !!b && a.contextBefore === b.contextBefore && a.contextAfter === b.contextAfter;
}

function matchesDuplicateSnapshot(
  actual: BookMetadata | undefined,
  expected: BookMetadata,
  actualState?: BookStateRecord,
  expectedState?: BookStateRecord
): actual is BookMetadata {
  return (
    !!actual &&
    actual.opfsKey === expected.opfsKey &&
    actual.contentHash === expected.contentHash &&
    actual.syncBookId === expected.syncBookId &&
    JSON.stringify(actualState) === JSON.stringify(expectedState)
  );
}

async function commitDuplicateEdition(
  target: BookMetadata,
  loser: BookMetadata,
  {
    winnerState,
    loserState,
    mergedState,
  }: NonNullable<Awaited<ReturnType<typeof prepareEditionMerge>>>,
  getFileStore: () => LocalFileStore
) {
  const db = await getFolioDB();
  const tx = db.transaction(['books', 'states', 'chapters', 'footnotes', 'assets'], 'readwrite');
  const booksStore = tx.objectStore('books');
  const states = tx.objectStore('states');
  const [current, other, currentState, otherState] = await Promise.all([
    booksStore.get(target.pathHash),
    booksStore.get(loser.pathHash),
    states.get(target.pathHash),
    states.get(loser.pathHash),
  ]);
  if (
    !matchesDuplicateSnapshot(current, target, currentState, winnerState) ||
    !matchesDuplicateSnapshot(other, loser, otherState, loserState)
  ) {
    await tx.done;
    return false;
  }
  const range = IDBKeyRange.bound([loser.pathHash], [loser.pathHash, []], false, true);
  try {
    if (!current.isPinned && other.isPinned) await booksStore.put({ ...current, isPinned: true });
    if (mergedState) await states.put(mergedState);
    await states.delete(loser.pathHash);
    await booksStore.delete(loser.pathHash);
    await tx.objectStore('chapters').delete(range);
    await tx.objectStore('footnotes').delete(range);
    await tx.objectStore('assets').delete(range);
    const released = other.opfsKey && !(await booksStore.index('by-opfsKey').count(other.opfsKey));
    await tx.done;
    forgetPdfPassword(loser.pathHash);
    if (released && other.opfsKey)
      await getFileStore()
        .deleteFile(other.opfsKey)
        .catch(() => {});
  } catch (error) {
    try {
      tx.abort();
    } catch {
      /* Already aborted by IndexedDB. */
    }
    await tx.done.catch(() => {});
    throw error;
  }
  return true;
}
