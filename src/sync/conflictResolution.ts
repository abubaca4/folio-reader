import type { BookStateRecord, BookmarkItem } from '@/types/book';

type Marks = Pick<BookStateRecord, 'bookmarks' | 'bookmarkTombstones'>;

function prefersBookmark(mark: BookmarkItem, prev: BookmarkItem): boolean {
  if (mark.createdAt !== prev.createdAt) return mark.createdAt > prev.createdAt;
  if (mark.anchor.updatedAt !== prev.anchor.updatedAt) {
    return mark.anchor.updatedAt > prev.anchor.updatedAt;
  }
  return JSON.stringify(mark) > JSON.stringify(prev);
}

// Bookmark IDs are never reused. Keep deletion evidence even after every known copy is gone.
export function mergeBookmarks(a: Marks, b: Marks): Marks {
  const deleted = new Map<string, number>();
  for (const marks of [a, b]) {
    for (const [id, at] of Object.entries(marks.bookmarkTombstones ?? {})) {
      deleted.set(id, Math.max(at, deleted.get(id) ?? 0));
    }
  }
  const live = new Map<string, BookmarkItem>();
  for (const mark of [...(a.bookmarks ?? []), ...(b.bookmarks ?? [])]) {
    const prev = live.get(mark.id);
    if (!deleted.has(mark.id) && (!prev || prefersBookmark(mark, prev))) {
      live.set(mark.id, mark);
    }
  }
  return {
    ...(a.bookmarks || b.bookmarks || deleted.size
      ? {
          bookmarks: [...live.values()].sort(
            (x, y) => y.createdAt - x.createdAt || (x.id < y.id ? -1 : 1)
          ),
        }
      : {}),
    ...(deleted.size ? { bookmarkTombstones: Object.fromEntries(deleted) } : {}),
  };
}

export function samePosition(a: BookStateRecord, b: BookStateRecord): boolean {
  return (
    Math.round(a.percent * 100) === Math.round(b.percent * 100) &&
    a.anchor?.chapterId === b.anchor?.chapterId &&
    a.anchor?.chapterIndex === b.anchor?.chapterIndex &&
    a.anchor?.blockIndex === b.anchor?.blockIndex &&
    a.anchor?.charOffset === b.anchor?.charOffset
  );
}

export type SyncConflictResolution = {
  outcome: 'local-silent' | 'remote-silent';
  winner: BookStateRecord;
};

export function resolveStateConflict(
  base: number | BookStateRecord | undefined,
  local: BookStateRecord,
  remote: BookStateRecord,
  sameEdition = true
): SyncConflictResolution {
  const moved = (s: BookStateRecord) =>
    base !== undefined && (typeof base === 'number' ? s.updatedAt > base : !samePosition(s, base));
  const localMoved = moved(local);
  const remoteMoved = moved(remote);
  const takeRemote =
    localMoved !== remoteMoved
      ? remoteMoved
      : sameEdition && localMoved && local.percent !== remote.percent
        ? remote.percent > local.percent
        : remote.updatedAt > local.updatedAt;
  return {
    outcome: takeRemote ? 'remote-silent' : 'local-silent',
    winner: { ...(takeRemote ? remote : local), ...mergeBookmarks(local, remote) },
  };
}
