import type { HeavyComputeAdapter, LocalFileStore } from '@/platform/types';
import {
  getFolioDB,
  getPersistedProgressIndex,
  getPersistedTombstones,
  listBooks,
  listBookStates,
} from '@/storage/db';
import { removeBookPayload } from '@/storage/cacheManager';
import { deleteCoverThumbnailForBook, resolveCloudSourcePathKey } from '@/storage/coverThumbnails';
import { CloudStorageError } from '@/storage/errors';
import type { SyncProvider } from '@/storage/providers';
import { forgetPdfPassword } from '@/parsers/pdfPassword';
import type { BookMetadata, BookStateRecord } from '@/types/book';
import { mergeProgressMetadata, type ProgressIndexEntry } from '../bookIdentity';
import { mergeBookmarks, resolveStateConflict } from '../conflictResolution';
import {
  buildLocalProgressIndexEntry,
  sortProgressIndexEntries,
  type HistorySnapshot,
} from '../localHistory';
import { matchesHistoryEdition } from '../replacement/openedEdition';
import {
  applyHistoryTombstones,
  areTombstonesEqual,
  entryToBookStateRecord,
  mergeProgressEntry,
  mergeTombstones,
  parseProgressIndexPayload,
} from './historyEntries';
import {
  decodeJsonGzip,
  encodeJsonGzip,
  PROGRESS_INDEX_PATH,
  supportsVersionedWrites,
  type RemoteProgressIndexFile,
} from './files';
import type { SyncHistoryRepository } from './historyRepository';
import type { resolveBookSyncIdentity } from './identity';

interface HistoryMergeActions {
  history: SyncHistoryRepository;
  getCompute: () => HeavyComputeAdapter;
  getFileStore: () => LocalFileStore;
  readRemoteProgressIndex: (provider: SyncProvider) => Promise<ProgressIndexEntry[]>;
  resolveBookSyncIdentity: (
    meta: BookMetadata,
    entries: readonly ProgressIndexEntry[]
  ) => ReturnType<typeof resolveBookSyncIdentity>;
  getSessionBase: (path: string) => number | undefined;
  recordSessionBaseUpdatedAt: (path: string, at: number) => void;
  emitRemoteStateAdopted: (state: BookStateRecord, previous?: BookStateRecord) => void;
}

interface OpenedBook {
  pathHash: string;
  baseUpdatedAt: number;
}

export interface HistoryMergeOptions {
  useSession: boolean;
  openedBook?: OpenedBook;
  pollReaderProgress?: () => boolean;
}

export async function mergeHistory(
  engine: HistoryMergeActions,
  provider: SyncProvider,
  baseline: HistorySnapshot | null,
  options: HistoryMergeOptions
) {
  const { pollReaderProgress } = options;
  let revision =
    pollReaderProgress &&
    (await readReaderPollRevision(engine, provider, baseline, pollReaderProgress));
  if (revision === null) return null;

  const local = await collectLocalHistory(engine, provider, options, revision?.remote.entries);
  const ancestors = new Map(baseline?.entries.map((entry) => [entry.bookId, entry]));
  for (let attempt = 1; ; attempt++) {
    const { remote, version, versioned } =
      revision ?? (await readHistoryRevision(provider, engine));
    revision = undefined;
    if (pollReaderProgress?.() === false) return null;
    const plan = reconcileHistory(local, remote, ancestors);
    if (
      plan.indexChanged &&
      !(await writeHistoryRevision(provider, engine, { plan, versioned, version, attempt }))
    )
      continue;
    const { merged, mergedTombstones, sortedIndex, pushed, indexChanged } = plan;
    const { entries, tombstones, stateByPath } = local;
    const committed = await engine.history.commitHistory(
      { entries, tombstones },
      { entries: sortedIndex, tombstones: mergedTombstones }
    );
    const pulledBookIds = await applyAcknowledgedHistory(engine, local, remote, committed, merged);
    return {
      sortedIndex,
      mergedTombstones,
      syncedBooks: pushed.size,
      pulledBookIds,
      indexChanged,
      previousStates: stateByPath,
      remoteEntries: remote.entries,
    };
  }
}

async function readReaderPollRevision(
  engine: HistoryMergeActions,
  provider: SyncProvider,
  baseline: HistorySnapshot | null,
  canPoll: () => boolean
) {
  if (!canPoll()) return null;
  const revision = await readHistoryRevision(provider, engine);
  if (!canPoll() || (baseline && sameHistory(revision.remote, baseline))) return null;
  return revision;
}

function sameHistory(a: HistorySnapshot, b: HistorySnapshot): boolean {
  return (
    JSON.stringify(a.entries) === JSON.stringify(b.entries) &&
    areTombstonesEqual(a.tombstones, b.tombstones)
  );
}

async function collectLocalHistory(
  engine: HistoryMergeActions,
  provider: SyncProvider,
  { useSession, openedBook }: HistoryMergeOptions,
  remoteEntries?: ProgressIndexEntry[]
) {
  const [entries, tombstones, books, states] = await Promise.all([
    getPersistedProgressIndex(),
    getPersistedTombstones(),
    listBooks(),
    listBookStates(),
  ]);
  const local = new Map(entries.map((e) => [e.bookId, e]));
  const stateByPath = new Map(states.map((s) => [s.pathHash, s]));
  const paths = new Map<string, { id: string; meta: BookMetadata }>();
  const sessionBases = new Map<string, number>();
  const placeholders = new Set<string>();
  // Reuse a reader poll's revision for identity lookup. Regular sync looks up identities before acquiring its revision.
  const lookup = books.some((b) => !b.syncBookId)
    ? (remoteEntries ?? (await engine.readRemoteProgressIndex(provider)))
    : [];
  for (const book of books) {
    const state = stateByPath.get(book.pathHash);
    if (book.cachedWithoutReading || (!state && !book.lastOpenedAt)) {
      // A never-opened offline pin is not history, but can still own a deleted payload.
      paths.set(book.pathHash, {
        id: book.syncBookId ?? `bk_${(book.contentHash || book.pathHash).slice(0, 24)}`,
        meta: book,
      });
      continue;
    }
    const { bookId, contentHash, updatedMeta } = await engine.resolveBookSyncIdentity(book, lookup);
    paths.set(book.pathHash, { id: bookId, meta: updatedMeta });
    const existing = local.get(bookId);
    if (state) placeholders.delete(bookId);
    else if (isPlaceholder(existing)) placeholders.add(bookId);
    const built = buildLocalProgressIndexEntry(
      updatedMeta,
      state ?? (existing && entryToBookStateRecord(book.pathHash, existing)),
      bookId,
      contentHash
    );
    local.set(bookId, existing ? mergeProgressEntry(built, existing) : built);
    const base = readSessionBase(engine, book.pathHash, useSession, openedBook);
    if (base !== undefined) sessionBases.set(bookId, base);
  }

  return { entries, tombstones, local, stateByPath, paths, sessionBases, placeholders };
}

function readSessionBase(
  engine: HistoryMergeActions,
  path: string,
  useSession: boolean,
  openedBook?: OpenedBook
) {
  if (!useSession) return;
  const base =
    engine.getSessionBase(path) ??
    (openedBook?.pathHash === path ? openedBook.baseUpdatedAt : undefined);
  return base !== undefined && base > 0 ? base : undefined;
}

function isPlaceholder(entry?: ProgressIndexEntry) {
  return !entry || (entry.stateUpdatedAt === 0 && !entry.p && !entry.anchor);
}

async function readHistoryRevision(provider: SyncProvider, engine: HistoryMergeActions) {
  const versioned = supportsVersionedWrites(provider);
  const { data, version } = versioned
    ? await provider.readVersionedSyncFile!(PROGRESS_INDEX_PATH)
    : { data: await provider.readSyncFile(PROGRESS_INDEX_PATH), version: null };
  if (versioned && (data === null) !== (version === null)) {
    throw new CloudStorageError({ code: 'CONFLICT', providerType: provider.providerType });
  }
  const remote = parseProgressIndexPayload(
    data
      ? await decodeJsonGzip<RemoteProgressIndexFile | ProgressIndexEntry[]>(
          data,
          engine.getCompute()
        )
      : null
  );
  return { remote, version, versioned };
}

type LocalHistory = Awaited<ReturnType<typeof collectLocalHistory>>;
function reconcileHistory(
  { tombstones, local, placeholders, sessionBases }: LocalHistory,
  remote: HistorySnapshot,
  ancestors: Map<string, ProgressIndexEntry>
) {
  const mergedTombstones = mergeTombstones(tombstones, remote.tombstones);
  const merged = new Map(remote.entries.map((e) => [e.bookId, e]));
  const pushed = new Set<string>();
  for (const [id, entry] of local) {
    if (entry.t <= (mergedTombstones[id] ?? -1)) continue;
    const other = merged.get(id);
    let next = entry;
    if (other && other.t > (mergedTombstones[id] ?? -1)) {
      // Opening a cached book with no saved state is not a rewind to zero.
      next = placeholders.has(id)
        ? {
            ...other,
            t: Math.max(entry.t, other.t),
            stateUpdatedAt: other.stateUpdatedAt ?? other.t,
            ...mergeProgressMetadata(other, entry),
          }
        : mergeProgressEntry(entry, other, ancestors.get(id) ?? sessionBases.get(id));
    }
    merged.set(id, next);
    if (JSON.stringify(next) !== JSON.stringify(other)) pushed.add(id);
  }
  applyHistoryTombstones(merged, mergedTombstones);
  const sortedIndex = sortProgressIndexEntries([...merged.values()]);
  const indexChanged = !sameHistory(remote, { entries: sortedIndex, tombstones: mergedTombstones });
  return { merged, mergedTombstones, sortedIndex, pushed, indexChanged };
}

async function writeHistoryRevision(
  provider: SyncProvider,
  engine: HistoryMergeActions,
  {
    plan,
    versioned,
    version,
    attempt,
  }: {
    plan: ReturnType<typeof reconcileHistory>;
    versioned: boolean;
    version: string | null;
    attempt: number;
  }
): Promise<boolean> {
  const { sortedIndex, mergedTombstones } = plan;
  const payload = Object.keys(mergedTombstones).length
    ? { entries: sortedIndex, tombstones: mergedTombstones }
    : sortedIndex;
  const bytes = await encodeJsonGzip(payload, engine.getCompute());
  try {
    if (versioned)
      await provider.writeVersionedSyncFile!(
        PROGRESS_INDEX_PATH,
        bytes,
        version,
        'application/gzip'
      );
    else await provider.writeSyncFile(PROGRESS_INDEX_PATH, bytes, 'application/gzip');
  } catch (error) {
    if (versioned && attempt < 3 && error instanceof CloudStorageError && error.code === 'CONFLICT')
      return false;
    throw error;
  }
  return true;
}

async function applyAcknowledgedHistory(
  engine: HistoryMergeActions,
  { local, paths, stateByPath }: LocalHistory,
  remote: HistorySnapshot,
  committed: HistorySnapshot,
  merged: Map<string, ProgressIndexEntry>
) {
  const remoteIds = new Set(remote.entries.map((e) => e.bookId));
  const pulledBookIds = new Set(
    remote.entries.filter((e) => !local.has(e.bookId) && merged.has(e.bookId)).map((e) => e.bookId)
  );
  for (const [path, { id, meta }] of paths) {
    const changed = await applyBookAcknowledgement(engine, meta, {
      id,
      entry: merged.get(id),
      previous: stateByPath.get(path),
      deletedAt: committed.tombstones[id],
    });
    if (changed && remoteIds.has(id)) pulledBookIds.add(id);
  }
  for (const id of Object.keys(committed.tombstones)) {
    const entry = local.get(id);
    if (entry)
      await deleteCoverThumbnailForBook({
        bookId: id,
        sourcePathKey: resolveCloudSourcePathKey(entry),
      });
  }
  return pulledBookIds;
}

async function applyBookAcknowledgement(
  engine: HistoryMergeActions,
  meta: BookMetadata,
  {
    id,
    entry,
    previous,
    deletedAt: ts,
  }: {
    id: string;
    entry?: ProgressIndexEntry;
    previous?: BookStateRecord;
    deletedAt?: number;
  }
) {
  const path = meta.pathHash;
  const ack = acknowledgementState(path, entry, meta);
  if (ack && ts === undefined) {
    engine.recordSessionBaseUpdatedAt(path, ack.updatedAt);
    if (JSON.stringify(previous) === JSON.stringify(ack)) return false;
  }
  const db = await getFolioDB();
  const tx = db.transaction(['states', 'books'], 'readwrite');
  const current = await tx.objectStore('states').get(path);
  const latest = await tx.objectStore('books').get(path);
  if (!matchesHistoryEdition(meta, latest)) return false;
  if (!ack || ts !== undefined) {
    if (ts !== undefined && Math.max(latest.lastOpenedAt, current?.updatedAt ?? 0) <= ts) {
      await tx.objectStore('states').delete(path);
      await tx.done;
      await removeTombstonedPayload(id, latest, engine.getFileStore());
    }
    return false;
  }

  if (previous && !current) return false;
  const next = mergeAcknowledgedBookState(current, previous, ack, entry, meta);
  if (JSON.stringify(current) === JSON.stringify(next)) return false;
  await tx.objectStore('states').put(next);
  await tx.done;
  engine.emitRemoteStateAdopted(next, current);
  return true;
}

function mergeAcknowledgedBookState(
  current: BookStateRecord | undefined,
  previous: BookStateRecord | undefined,
  ack: BookStateRecord,
  entry: ProgressIndexEntry | undefined,
  meta: BookMetadata
) {
  let next = ack;
  if (current && JSON.stringify(current) !== JSON.stringify(previous)) {
    // A bookmark-only edit in flight must not turn the old position into a rewind.
    next = previous
      ? resolveStateConflict(
          previous,
          current,
          ack,
          !entry?.contentHash || !meta.contentHash || entry.contentHash === meta.contentHash
        ).winner
      : { ...current, ...mergeBookmarks(current, ack) };
  }
  return next;
}

function acknowledgementState(
  path: string,
  entry: ProgressIndexEntry | undefined,
  meta: BookMetadata
) {
  if (!entry) return undefined;
  const state = entryToBookStateRecord(path, entry);
  if (entry.contentHash && entry.contentHash !== meta.contentHash)
    state.positionContentHash = entry.contentHash;
  return state;
}

async function removeTombstonedPayload(
  id: string,
  metadata: BookMetadata,
  fileStore: LocalFileStore
) {
  const path = metadata.pathHash;
  forgetPdfPassword(path);
  await removeBookPayload(path, fileStore);
  await deleteCoverThumbnailForBook({
    bookId: id,
    pathHash: path,
    sourcePathKey: resolveCloudSourcePathKey(metadata),
  });
}
