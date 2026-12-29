import type { BookMetadata, BookStateRecord } from '@/types/book';
import {
  getProgressLastOpenedAt,
  mergeProgressMetadata,
  type ProgressIndexEntry,
} from '../bookIdentity';
import { mergeBookmarks, resolveStateConflict } from '../conflictResolution';
import { buildLocalProgressIndexEntry, sortProgressIndexEntries } from '../localHistory';
import type { DeletionTombstones } from './files';

export function entryToBookStateRecord(
  pathHash: string,
  entry: ProgressIndexEntry
): BookStateRecord {
  return {
    pathHash,
    updatedAt: entry.stateUpdatedAt ?? entry.t,
    percent: entry.p,
    anchor: entry.anchor,
    bookmarks: entry.bookmarks,
    bookmarkTombstones: entry.bookmarkTombstones,
    syncBookId: entry.bookId,
    perBookOverrides: entry.perBookOverrides,
  };
}

export function retainCachedHistory(
  meta: BookMetadata,
  state: BookStateRecord | undefined,
  bookId: string,
  contentHash: string,
  previous: ProgressIndexEntry | undefined
) {
  const openedInHistory = previous && getProgressLastOpenedAt(previous) > 0;
  if ((meta.cachedWithoutReading || (!state && !meta.lastOpenedAt)) && !openedInHistory) return;
  const entry = buildLocalProgressIndexEntry(
    meta,
    state ??
      (previous
        ? entryToBookStateRecord(meta.pathHash, previous)
        : {
            pathHash: meta.pathHash,
            updatedAt: meta.lastOpenedAt,
            percent: 0,
            syncBookId: bookId,
          }),
    bookId,
    contentHash || previous?.contentHash || ''
  );
  if (previous) Object.assign(entry, mergeProgressMetadata(entry, previous));
  return entry;
}

export function parseProgressIndexPayload(
  parsed:
    | ProgressIndexEntry[]
    | { entries?: ProgressIndexEntry[]; tombstones?: unknown }
    | null
    | undefined
): { entries: ProgressIndexEntry[]; tombstones: DeletionTombstones } {
  if (!parsed) return { entries: [], tombstones: {} };
  if (Array.isArray(parsed)) return { entries: sortProgressIndexEntries(parsed), tombstones: {} };
  const entries = Array.isArray(parsed.entries) ? sortProgressIndexEntries(parsed.entries) : [];
  const tombstones: DeletionTombstones = {};
  if (
    parsed.tombstones &&
    typeof parsed.tombstones === 'object' &&
    !Array.isArray(parsed.tombstones)
  ) {
    for (const [k, v] of Object.entries(parsed.tombstones as Record<string, unknown>)) {
      if (typeof v === 'number' && Number.isFinite(v) && v > 0) {
        tombstones[k] = v;
      }
    }
  }
  return { entries, tombstones };
}

export function mergeTombstones(
  local: DeletionTombstones,
  remote: DeletionTombstones
): DeletionTombstones {
  const out: DeletionTombstones = { ...local };
  for (const [bookId, ts] of Object.entries(remote)) {
    if (typeof ts === 'number' && Number.isFinite(ts) && ts > 0) {
      out[bookId] = Math.max(out[bookId] ?? 0, ts);
    }
  }
  return out;
}

export function areTombstonesEqual(a: DeletionTombstones, b: DeletionTombstones): boolean {
  const aKeys = Object.keys(a);
  const bKeys = Object.keys(b);
  if (aKeys.length !== bKeys.length) return false;
  for (const k of aKeys) {
    if (a[k] !== b[k]) return false;
  }
  return true;
}

export function mergeProgressEntry(
  base: ProgressIndexEntry,
  incoming: ProgressIndexEntry,
  ancestor?: ProgressIndexEntry | number
): ProgressIndexEntry {
  const local = entryToBookStateRecord('', base);
  const remote = entryToBookStateRecord('', incoming);
  const takeRemote =
    resolveStateConflict(
      typeof ancestor === 'object' ? entryToBookStateRecord('', ancestor) : ancestor,
      local,
      remote,
      areSameProgressEdition(base, incoming)
    ).outcome === 'remote-silent';
  const winner = takeRemote ? incoming : base;
  const loser = takeRemote ? base : incoming;
  return {
    ...loser,
    ...winner,
    ...mergeEditionMetadata(winner, loser),
    t: Math.max(base.t, incoming.t),
    stateUpdatedAt: winner.stateUpdatedAt ?? winner.t,
    anchor: winner.anchor,
    ...mergeBookmarks(base, incoming),
    ...mergeProgressMetadata(winner, loser),
    perBookOverrides: winner.perBookOverrides ?? loser.perBookOverrides,
  };
}

function areSameProgressEdition(a: ProgressIndexEntry, b: ProgressIndexEntry) {
  return !a.contentHash || !b.contentHash || a.contentHash === b.contentHash;
}

function mergeEditionMetadata(winner: ProgressIndexEntry, loser: ProgressIndexEntry) {
  return {
    contentHash: winner.contentHash || loser.contentHash,
    sourceUri: winner.sourceUri ?? loser.sourceUri,
    sourceId: winner.sourceId ?? loser.sourceId,
    providerHashes:
      winner.providerHashes || loser.providerHashes
        ? { ...loser.providerHashes, ...winner.providerHashes }
        : undefined,
    format: winner.format ?? loser.format,
    archiveInnerPath: winner.archiveInnerPath ?? loser.archiveInnerPath,
    title: winner.title ?? loser.title,
    author: winner.author ?? loser.author,
  };
}

export function applyHistoryTombstones(
  entries: Map<string, ProgressIndexEntry>,
  tombstones: DeletionTombstones
) {
  for (const [id, at] of Object.entries(tombstones)) {
    if ((entries.get(id)?.t ?? 0) <= at) entries.delete(id);
    else delete tombstones[id];
  }
}
