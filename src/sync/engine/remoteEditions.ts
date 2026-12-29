import type { LocalFileStore } from '@/platform/types';
import { getBookMetadata, getFolioDB, listBooks } from '@/storage/db';
import {
  resolveCloudSourcePathKey,
  syncUpdatedBookCoverThumbnail,
} from '@/storage/coverThumbnails';
import {
  parseSourceUri,
  resolveCloudHistorySource,
  type BookSourceProvider,
} from '@/storage/providers';
import type { BookMetadata, BookStateRecord } from '@/types/book';
import { matchBookIdentity, type ProgressIndexEntry } from '../bookIdentity';
import { stageBookReplacement } from '../bookReplacement';
import { historyArchiveMember } from '../historySource';
import { extractCleanRemotePath, upsertLocalProgressIndexForBook } from '../localHistory';
import { readCachedEdition } from '../replacement/openedEdition';
import { needsRemoteSourceRefresh, probeRemoteFile } from '../replacement/remoteVersion';
import type { RemoteBookUpdateResult } from './contracts';

interface RemoteEditionOptions {
  getFileStore: () => LocalFileStore;
  getBookSourceProviders?: () => BookSourceProvider[];
  isOnline: () => boolean;
  now: () => number;
  reparse?: (meta: BookMetadata) => Promise<BookMetadata>;
  markBookStateDirty: (path: string) => Promise<void>;
  emitRemoteBookUpdated: (meta: BookMetadata, state?: BookStateRecord) => void;
}

export class RemoteEditionUpdates {
  private readonly remoteBookUpdateInFlight = new Map<string, Promise<RemoteBookUpdateResult>>();

  constructor(private readonly options: RemoteEditionOptions) {}

  /**
   * Re-downloads new editions of locally cached cloud books after a pull.
   * Probe missing or changed hashes and retry previously interrupted updates
   * (via `checkRemoteBookUpdate`, which itself downloads only on a live
   * meta change); unchanged cached books cost no provider requests.
   * History-only books without a local payload are left alone; per-book
   * failures are isolated so one unreadable edition cannot fail the cycle.
   * Server replacements not reflected in the index (external edits) are
   * still caught by the open-time probes.
   */
  async downloadChangedCachedBooks(
    remoteEntries: ProgressIndexEntry[],
    backendId: string,
    checkUpdate: (book: BookMetadata) => Promise<RemoteBookUpdateResult>
  ) {
    if (!this.options.getBookSourceProviders) return { updated: 0, failed: 0 };
    // A local reading edit can win the merge and publish its old hash before
    // the download finishes. Keep failed probes across restarts for this backend.
    const db = await getFolioDB();
    const key = 'pending-book-updates:' + backendId;
    const pending = new Map(
      (await db.get('syncCache', key))?.value as [string, string][] | undefined
    );
    const index = buildRemoteEditionIndex(remoteEntries);
    const books = await listBooks();
    let updated = 0;
    let failed = 0;
    for (const book of books) {
      if (!book.sourceId || !book.opfsKey) continue;
      const cached = await this.options
        .getFileStore()
        .exists(book.opfsKey)
        .catch(() => false);
      if (!cached) continue;
      const entry = findCachedBookProgress(index, book);
      if (!entry) continue;
      const sameHash = hasSameContentHash(book, entry);
      const retry = pending.get(book.pathHash) === book.opfsKey;
      if (sameHash && !retry) continue;
      try {
        const result = await checkUpdate(book);
        if (result.status === 'updated') updated++;
        if (result.status !== 'skipped') {
          pending.delete(book.pathHash);
          continue;
        }
      } catch {
        // Staged downloads leave the previous edition readable.
        failed++;
      }
      pending.set(book.pathHash, book.opfsKey);
    }
    await this.persistPendingUpdates(db, key, pending, books);
    return { updated, failed };
  }

  private async persistPendingUpdates(
    db: Awaited<ReturnType<typeof getFolioDB>>,
    key: string,
    pending: Map<string, string>,
    books: BookMetadata[]
  ) {
    const liveKeys = new Set(books.map((book) => book.pathHash));
    for (const path of pending.keys()) if (!liveKeys.has(path)) pending.delete(path);
    if (pending.size)
      await db.put('syncCache', { key, value: [...pending], updatedAt: this.options.now() });
    else await db.delete('syncCache', key);
  }

  /**
   * Background check for an updated cloud book edition (`eTag` / `size` / `mtime` changed).
   * Streams updated file to OPFS, re-parses, updates `contentHash`, and re-resolves saved `ReadingAnchor`.
   * Concurrent checks for the same book (reader open vs. sync sweep) are coalesced.
   */
  async checkRemoteBookUpdate(
    book: BookMetadata,
    signal?: AbortSignal
  ): Promise<RemoteBookUpdateResult> {
    const pending = this.remoteBookUpdateInFlight.get(book.pathHash);
    if (pending) return pending;
    const update = this.checkRemoteBookUpdateUnlocked(book, signal).finally(() =>
      this.remoteBookUpdateInFlight.delete(book.pathHash)
    );
    this.remoteBookUpdateInFlight.set(book.pathHash, update);
    return update;
  }

  private async checkRemoteBookUpdateUnlocked(
    requested: BookMetadata,
    signal?: AbortSignal
  ): Promise<RemoteBookUpdateResult> {
    const book = await getBookMetadata(requested.pathHash);
    const { getBookSourceProviders } = this.options;
    if (!book?.sourceId || !book.opfsKey || !getBookSourceProviders) {
      return { status: 'skipped', reason: 'not-a-cloud-book' };
    }
    if (!this.options.isOnline()) {
      return { status: 'skipped', reason: 'offline' };
    }

    const providers = getBookSourceProviders();
    const uri = book.sourceUri ? parseSourceUri(book.sourceUri) : null;
    const sourceProvider = resolveCloudHistorySource(providers, book.sourceId, uri);
    if (!sourceProvider) {
      return { status: 'skipped', reason: 'account-mismatch' };
    }
    const account = sourceProvider.getAccountLabel?.();
    if (!(await sourceProvider.isAuthenticated())) {
      return { status: 'skipped', reason: 'unauthenticated' };
    }

    const cleanRemotePath = extractCleanRemotePath(book);
    const archiveSep = cleanRemotePath.indexOf('::');
    const outerRelativePath =
      archiveSep >= 0 ? cleanRemotePath.slice(0, archiveSep) : cleanRemotePath;

    const remoteMeta = await probeRemoteFile(sourceProvider, outerRelativePath);
    if (!remoteMeta || remoteMeta.isFolder) {
      return { status: 'skipped', reason: 'not-found' };
    }

    if (!needsRemoteSourceRefresh(book, remoteMeta)) {
      return { status: 'up-to-date' };
    }

    const staged = await stageBookReplacement({
      book,
      fileStore: this.options.getFileStore(),
      signal,
      now: this.options.now,
      validateSource: () => sourceProvider.getAccountLabel?.() === account,
      reparse: this.options.reparse,
      write: async (key) =>
        this.options
          .getFileStore()
          .writeFromStream(key, await sourceProvider.downloadFileStream(outerRelativePath, signal)),
    });
    let replacement: Awaited<ReturnType<typeof staged.commit>>;
    try {
      replacement = await staged.commit((parsed, current) => ({
        ...parsed,
        sourceId: current.sourceId,
        sourceUri: current.sourceUri,
        syncBookId: current.syncBookId,
        contentHash: staged.contentHash,
        providerHash: remoteMeta.providerHash,
        remoteEtag: remoteMeta.eTag,
        ...(book.sourceId?.startsWith('dropbox') && remoteMeta.eTag
          ? { remoteRev: remoteMeta.eTag }
          : {}),
        remoteSize: remoteMeta.size,
        remoteMtime: remoteMeta.mtime,
        remoteLastModified: remoteMeta.mtime,
      }));
    } finally {
      await staged.discard();
    }

    const { metadata: updatedMeta } = replacement;
    await upsertLocalProgressIndexForBook(updatedMeta).catch(() => {});
    await syncUpdatedBookCoverThumbnail({
      meta: updatedMeta,
      prevMeta: book,
      sourcePathKey: resolveCloudSourcePathKey({
        sourceId: updatedMeta.sourceId,
        relativePath: updatedMeta.relativePath,
        sourceUri: updatedMeta.sourceUri,
      }),
    }).catch(() => {});
    await this.options.markBookStateDirty(updatedMeta.pathHash).catch(() => {});
    const live = await readCachedEdition(updatedMeta.pathHash, updatedMeta);
    if (!live) return { status: 'skipped', reason: 'edition-changed' };
    this.options.emitRemoteBookUpdated(live.metadata, live.state);
    return { status: 'updated', ...live };
  }
}

function buildRemoteEditionIndex(remoteEntries: ProgressIndexEntry[]) {
  const byId = new Map(remoteEntries.map((e) => [e.bookId, e]));
  const bySourceUri = new Map<string, ProgressIndexEntry>();
  for (const entry of remoteEntries) {
    if (entry.sourceUri && !historyArchiveMember(entry) && !bySourceUri.has(entry.sourceUri))
      bySourceUri.set(entry.sourceUri, entry);
  }
  return { byId, bySourceUri, remoteEntries };
}

function findCachedBookProgress(
  { byId, bySourceUri, remoteEntries }: ReturnType<typeof buildRemoteEditionIndex>,
  book: BookMetadata
) {
  return (
    (book.syncBookId ? byId.get(book.syncBookId) : undefined) ??
    (book.sourceUri && !historyArchiveMember(book) ? bySourceUri.get(book.sourceUri) : undefined) ??
    matchBookIdentity(remoteEntries, {
      contentHash: book.contentHash,
      providerHash: book.providerHash,
      providerHashKey: book.sourceId,
      pathOrUri: book.sourceUri ?? book.relativePath,
      fileName: book.fileName,
      archiveInnerPath: book.archiveInnerPath,
      title: book.title,
      author: book.authors?.[0],
      fileSize: book.fileSize,
    })?.entry
  );
}

function hasSameContentHash(book: BookMetadata, entry: ProgressIndexEntry) {
  return Boolean(
    book.contentHash &&
    entry.contentHash &&
    book.contentHash.toLowerCase() === entry.contentHash.toLowerCase()
  );
}
