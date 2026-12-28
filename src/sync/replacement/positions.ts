import { buildChapterMetrics, computeGlobalPercent } from '@/reader/chapterMetrics';
import { getFolioDB } from '@/storage/db';
import { isFixedPageFormat } from '@/types/book';
import type { BookMetadata, ChapterRecord, ReadingAnchor, BookStateRecord } from '@/types/book';
import { extractBlocksFromChapterHtml, resolveAnchorPositionInChapterHtml } from './context';

type Hit = ReturnType<typeof resolveAnchorPositionInChapterHtml>;
type Blocks = ReturnType<typeof extractBlocksFromChapterHtml>;

function target(book: BookMetadata, anchor: ReadingAnchor) {
  const ids = book.chapterIds ?? book.spineHrefs;
  const id = anchor.chapterId;
  let index = ids?.indexOf(id) ?? -1;
  if (index < 0 && ids?.length && id)
    index = ids.findIndex((candidate) => candidate.toLowerCase() === id.toLowerCase());
  if (!ids?.length || !id) index = Math.round(anchor.chapterIndex);
  if (isFixedPageFormat(book.format))
    index = Math.max(0, Math.min(anchor.chapterIndex, book.chapterCount - 1));
  if (index >= book.chapterCount) index = -1;
  return { anchor, index, preferred: index, hit: null as Hit, rank: index < 0 ? 0 : 2 };
}
type Target = ReturnType<typeof target>;

function consider(item: Target, chapterIndex: number, blocks: Blocks) {
  const { anchor, preferred } = item;
  const preferredRow = preferred === chapterIndex;
  const long = (anchor.contextBefore + anchor.contextAfter).trim().length >= 8;
  if (!preferredRow && (item.rank >= 4 || (!long && preferred >= 0))) return;
  const full = long && resolveAnchorPositionInChapterHtml(blocks, anchor, true);
  const exact = full && full.matchedByContext;
  const rank = exact ? (preferredRow ? 5 : 4) : preferredRow ? 3 : 1;
  if (rank <= item.rank) return;
  const hit = exact ? full : resolveAnchorPositionInChapterHtml(blocks, anchor);
  if (!preferredRow && !hit?.matchedByContext) return;
  Object.assign(item, { hit, index: chapterIndex, rank });
}

function prepare(previous: BookMetadata, book: BookMetadata, state: BookStateRecord, now: number) {
  const before = buildChapterMetrics(previous);
  const after = buildChapterMetrics(book);
  const main = state.anchor && target(book, state.anchor);
  const marks = state.bookmarks?.map((mark) => target(book, mark.anchor)) ?? [];
  const targets = main ? [main, ...marks] : marks;

  function restore(item: Target, percent: number, time: number) {
    const { anchor, index, hit } = item;
    if (index < 0) return anchor;
    const oldIndex = Math.max(0, Math.min(before.chapterCount - 1, anchor.chapterIndex));
    const offset = (percent / 100) * before.totalWeight - (before.cumulativeStarts[oldIndex] ?? 0);
    const fraction = hit?.totalChapterChars
      ? hit.charPosInChapter / hit.totalChapterChars
      : offset / Math.max(1, after.weights[index] ?? 1);
    const globalPercent = computeGlobalPercent(after, index, Math.max(0, Math.min(1, fraction)));
    const id = after.fixedPages
      ? book.format + '-' + index
      : (book.chapterIds ?? book.spineHrefs)?.[index];
    return {
      ...anchor,
      chapterId: id ?? anchor.chapterId,
      chapterIndex: index,
      globalPercent,
      updatedAt: time,
      blockIndex: hit?.blockIndex ?? anchor.blockIndex,
      charOffset: hit?.charOffset ?? anchor.charOffset,
    };
  }

  function restoreBookmark(item: Target) {
    const { anchor } = item;
    const next = restore(item, anchor.globalPercent, anchor.updatedAt);
    if (
      !after.fixedPages &&
      next.chapterId === anchor.chapterId &&
      next.chapterIndex === anchor.chapterIndex &&
      next.blockIndex === anchor.blockIndex &&
      next.charOffset === anchor.charOffset
    )
      return anchor;
    return next;
  }

  function finish(): BookStateRecord {
    const result = { ...state };
    delete result.positionContentHash;
    if (state.bookmarks)
      result.bookmarks = state.bookmarks.map((mark, i) => ({
        ...mark,
        anchor: restoreBookmark(marks[i]!),
      }));
    if (main && main.index < 0) return result;
    result.updatedAt = Math.max(now, state.updatedAt);
    if (main) {
      result.anchor = restore(main, state.percent, now);
      result.percent = result.anchor.globalPercent;
    } else
      result.percent = Math.max(
        0,
        Math.min(
          100,
          Math.round(((state.percent * before.totalWeight) / after.totalWeight) * 100) / 100
        )
      );
    return result;
  }

  function accept(row: ChapterRecord) {
    const blocks = extractBlocksFromChapterHtml(row.html, book.format);
    for (const item of targets) consider(item, row.chapterIndex, blocks);
  }
  return { accept, finish, targets, fixed: after.fixedPages };
}

function received(book: BookMetadata, state: BookStateRecord) {
  if (!state.positionContentHash || state.positionContentHash !== book.contentHash) return;
  const result = { ...state };
  delete result.positionContentHash;
  return result;
}

export function recalculateBookStateAfterReplace(
  previous: BookMetadata,
  book: BookMetadata,
  state: BookStateRecord | undefined,
  now = Date.now(),
  chapters: readonly ChapterRecord[] = []
) {
  if (!state) return;
  const existing = received(book, state);
  if (existing) return existing;
  const plan = prepare(previous, book, state, now);
  chapters.forEach(plan.accept);
  return plan.finish();
}

export async function prepareReplacementState(
  previous: BookMetadata,
  book: BookMetadata,
  state: BookStateRecord | undefined,
  now = Date.now()
) {
  if (!state) return;
  const existing = received(book, state);
  if (existing) return existing;
  const plan = prepare(previous, book, state, now);
  if (!plan.fixed && plan.targets.length) {
    const db = await getFolioDB();
    const tx = db.transaction('chapters');
    if (book.format === 'txt') {
      const indices = new Set(plan.targets.map((t) => t.anchor.chapterIndex));
      for (const index of indices) {
        const row = await tx.store.get([book.pathHash, index]);
        if (row) plan.accept(row);
      }
    } else {
      let cursor = await tx.store.index('by-pathHash').openCursor(book.pathHash);
      while (cursor) {
        plan.accept(cursor.value);
        cursor = await cursor.continue();
      }
    }
    await tx.done;
  }
  return plan.finish();
}
