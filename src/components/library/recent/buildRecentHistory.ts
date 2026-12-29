import { getCloudRecentHistory, type UnifiedHistoryItem } from '@/components/library/recentHistory';
import { getConnectionStore, parseSourceUri, stripLocalCloudCachePrefix } from '@/storage';
import { createHistoryAccountResolver, historyArchiveMember } from '@/sync/historySource';
import { getProgressLastOpenedAt } from '@/sync/bookIdentity';
import { isNewerBookEdition } from '@/sync/localHistory';
import { matchBookIdentity, type ProgressIndexEntry } from '@/sync';
import type { BookMetadata, BookStateRecord } from '@/types/book';

type ResolveAccount = ReturnType<typeof createHistoryAccountResolver>;
type CanonicalHistoryKey = (item: UnifiedHistoryItem) => string | undefined;

function findSyncedCopy(
  book: BookMetadata,
  member: string | undefined,
  candidateEntries: ProgressIndexEntry[],
  resolveAccount: ResolveAccount
) {
  const bookUri = book.sourceUri ? parseSourceUri(book.sourceUri) : null;
  const account = resolveAccount(book.sourceUri);
  const bookHash = book.contentHash?.trim().toLowerCase();
  return candidateEntries.length > 0
    ? matchBookIdentity(
        bookUri?.providerType === 'webdav' && account
          ? candidateEntries.filter((entry) => {
              if (bookHash && entry.contentHash.trim().toLowerCase() === bookHash) return true;
              const otherUri = entry.sourceUri ? parseSourceUri(entry.sourceUri) : null;
              return (
                otherUri?.providerType !== 'webdav' || account === resolveAccount(entry.sourceUri)
              );
            })
          : candidateEntries,
        {
          contentHash: book.contentHash,
          providerHash: book.providerHash,
          providerHashKey: book.sourceId,
          pathOrUri: member ? book.relativePath : (book.sourceUri ?? book.relativePath),
          fileName: book.fileName,
          title: book.title,
          author: book.authors[0],
        }
      )
    : null;
}

function makeCachedHistoryItem(
  book: BookMetadata,
  localState: BookStateRecord | undefined,
  member: string | undefined,
  syncedEntry: ProgressIndexEntry | undefined,
  syncedOpenedAt: number
): UnifiedHistoryItem {
  return {
    key: `local:${book.pathHash}`,
    title: book.title,
    author: book.authors[0],
    format: book.format,
    fileSize: book.fileSize,
    percent: getCachedHistoryPercent(localState, syncedEntry),
    lastReadAt: Math.max(book.lastOpenedAt || 0, syncedOpenedAt),
    isCached: true,
    isPinned: book.isPinned,
    localBook: book,
    contentHash: book.contentHash || syncedEntry?.contentHash || undefined,
    syncedContentHash: syncedEntry?.contentHash || undefined,
    bookId: book.syncBookId ?? syncedEntry?.bookId,
    sourceId: book.sourceId,
    sourceUri: book.sourceUri ?? syncedEntry?.sourceUri,
    archiveInnerPath: member,
    relativePath: book.relativePath,
    fileName: book.fileName,
    providerType: getCachedProviderType(book, syncedEntry),
  };
}

function getCachedHistoryPercent(
  localState: BookStateRecord | undefined,
  syncedEntry: ProgressIndexEntry | undefined
) {
  const localPct = localState?.percent ?? 0;
  const localUpdated = localState?.updatedAt ?? 0;
  const remotePct = syncedEntry?.p ?? 0;
  const remoteUpdated = syncedEntry?.stateUpdatedAt ?? syncedEntry?.t ?? 0;
  return Math.round((remoteUpdated > localUpdated ? remotePct : localPct) * 10) / 10;
}

function getCachedProviderType(book: BookMetadata, syncedEntry: ProgressIndexEntry | undefined) {
  const parsedUri = book.sourceUri ? parseSourceUri(book.sourceUri) : null;
  return (
    parsedUri?.providerType ??
    (book.sourceId
      ? book.sourceId.split(':')[0]
      : syncedEntry?.sourceUri
        ? parseSourceUri(syncedEntry.sourceUri)?.providerType
        : undefined) ??
    'local'
  );
}

export async function buildRecentHistory(
  cachedList: BookMetadata[],
  statesList: BookStateRecord[],
  idxList: ProgressIndexEntry[]
): Promise<UnifiedHistoryItem[]> {
  const stateByHash = new Map<string, BookStateRecord>(statesList.map((s) => [s.pathHash, s]));

  const resolveAccount = createHistoryAccountResolver(
    [...cachedList, ...idxList],
    getConnectionStore().getBookSourceProviders()
  );
  const canonicalHistoryKey = (item: UnifiedHistoryItem): string | undefined => {
    if (!item.providerType || item.providerType === 'local') return;
    const account = resolveAccount(item.sourceUri) ?? item.sourceId;
    const uri = item.sourceUri ? parseSourceUri(item.sourceUri) : null;
    const path = uri?.relativePath ?? item.relativePath;
    if (!account || !path) return;
    const outer = stripLocalCloudCachePrefix(path).split('::')[0];
    return JSON.stringify([item.providerType, account, outer, item.archiveInnerPath]);
  };
  const indexByMember = new Map<string | undefined, ProgressIndexEntry[]>();
  for (const entry of idxList) {
    const member = historyArchiveMember(entry);
    const entries = indexByMember.get(member) ?? [];
    entries.push(entry);
    indexByMember.set(member, entries);
  }
  const matchedIndexEntries = new Set<ProgressIndexEntry>();
  const merged: UnifiedHistoryItem[] = [];

  for (const book of cachedList) {
    const localState = stateByHash.get(book.pathHash);
    const member = historyArchiveMember(book);
    const matched = findSyncedCopy(book, member, indexByMember.get(member) ?? [], resolveAccount);
    const syncedEntry = matched?.entry;
    const syncedOpenedAt = syncedEntry ? getProgressLastOpenedAt(syncedEntry) : 0;
    if (book.cachedWithoutReading && !syncedOpenedAt) continue;
    if (syncedEntry) {
      matchedIndexEntries.add(syncedEntry);
    }
    merged.push(makeCachedHistoryItem(book, localState, member, syncedEntry, syncedOpenedAt));
  }

  const cloudHistory = getCloudRecentHistory(idxList, matchedIndexEntries);
  const combined = [...merged, ...cloudHistory].sort((a, b) => b.lastReadAt - a.lastReadAt);
  const groups = groupHistoryCopies(combined, resolveAccount, canonicalHistoryKey);
  const deduped: UnifiedHistoryItem[] = [];
  for (const copies of groups.values()) {
    deduped.push(
      copies.length === 1
        ? copies[0]!
        : await combineHistoryCopies(copies, canonicalHistoryKey, stateByHash)
    );
  }
  return deduped;
}

function groupHistoryCopies(
  combined: UnifiedHistoryItem[],
  resolveAccount: ResolveAccount,
  canonicalHistoryKey: CanonicalHistoryKey
) {
  // The same book opened from two sources (e.g. WebDAV + OneDrive), or cached
  // again after an edition/source-identity change, can leave two rows. Merge
  // rows sharing a contentHash, a bookId, or the canonical cloud path into a
  // single row: the newest row wins (including its source icon), while
  // cached/pinned flags and a local cached copy are kept from any duplicate.
  const parent = combined.map((_, i) => i);
  const findRoot = (x: number): number => {
    let root = x;
    while (parent[root] !== root) root = parent[root]!;
    while (parent[x] !== root) {
      const next = parent[x]!;
      parent[x] = root;
      x = next;
    }
    return root;
  };
  const keyOwner = new Map<string, number>();
  combined.forEach((item, idx) => {
    const keys: string[] = [];
    const hash = item.contentHash?.trim().toLowerCase();
    // Older FB2/EPUB entries can carry the hash of the entire ZIP and
    // even the same sync ID. Neither identifies a particular member.
    if (hash) keys.push(JSON.stringify(['hash', hash, item.archiveInnerPath]));
    const account = item.providerType === 'webdav' ? resolveAccount(item.sourceUri) : undefined;
    if (item.bookId) keys.push(JSON.stringify(['id', item.bookId, item.archiveInnerPath, account]));
    const canonical = canonicalHistoryKey(item);
    if (canonical) keys.push(`p:${canonical}`);
    for (const key of keys) {
      const owner = keyOwner.get(key);
      if (owner === undefined) {
        keyOwner.set(key, idx);
      } else {
        const a = findRoot(owner);
        const b = findRoot(idx);
        if (a !== b) parent[b] = a;
      }
    }
  });
  const copiesByRoot = new Map<number, UnifiedHistoryItem[]>();
  combined.forEach((item, idx) => {
    const root = findRoot(idx);
    const copies = copiesByRoot.get(root);
    if (copies) copies.push(item);
    else copiesByRoot.set(root, [item]);
  });
  return copiesByRoot;
}

async function combineHistoryCopies(
  copies: UnifiedHistoryItem[],
  canonicalHistoryKey: CanonicalHistoryKey,
  stateByHash: Map<string, BookStateRecord>
): Promise<UnifiedHistoryItem> {
  const recent = copies[0]!;
  const targetHash = copies
    .find((copy) => copy.syncedContentHash)
    ?.syncedContentHash?.trim()
    .toLowerCase();
  const cached = copies.filter((copy) => copy.localBook);
  let edition =
    cached.find((copy) => targetHash && copy.contentHash?.trim().toLowerCase() === targetHash) ??
    cached[0] ??
    recent;
  const editionPath = canonicalHistoryKey(edition);
  // When both editions have their own synced entry, its hash alone says
  // nothing about which file is newer. Check file metadata and the text
  // around the saved position only for cached copies of the same path.
  for (const candidate of cached) {
    if (
      !editionPath ||
      canonicalHistoryKey(candidate) !== editionPath ||
      !edition.localBook ||
      !candidate.localBook ||
      edition.contentHash === candidate.contentHash
    )
      continue;
    const state = stateByHash.get(edition.localBook.pathHash);
    if (
      await isNewerBookEdition(edition.localBook, candidate.localBook, state).catch(() => false)
    ) {
      edition = candidate;
    }
  }
  return {
    ...recent,
    copies,
    isPinned: copies.some((copy) => copy.isPinned),
    isCached: cached.length > 0,
    contentHash: edition.contentHash,
    fileSize: edition.fileSize ?? recent.fileSize,
    localBook: edition.localBook,
  };
}
