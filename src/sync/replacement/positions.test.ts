import 'fake-indexeddb/auto';
import { expect, it } from 'vitest';
import { getFolioDB } from '@/storage/db';
import type { BookMetadata, BookStateRecord, ChapterRecord } from '@/types/book';
import { prepareReplacementState } from './positions';

const book = {
  format: 'fb2',
  pathHash: 'stage',
  chapterIds: ['a'],
  chapterCount: 1,
} as BookMetadata;
const anchor = {
  chapterId: 'a',
  chapterIndex: 0,
  blockIndex: 0,
  charOffset: 5,
  contextBefore: 'first',
  contextAfter: ' half',
  globalPercent: 50,
  updatedAt: 1,
};
const state: BookStateRecord = {
  pathHash: 'live',
  anchor,
  percent: 50,
  updatedAt: 1,
  bookmarks: [{ id: 'keep', label: 'label', createdAt: 1, anchor }],
  bookmarkTombstones: { gone: 3 },
  perBookOverrides: { size: 18 },
};

it('finds a full phrase after an insertion despite a reused id, including bookmarks', async () => {
  const db = await getFolioDB();
  for (const [chapterIndex, text] of ['first other', 'new', 'the first half'].entries()) {
    await db.put('chapters', {
      pathHash: 'stage',
      chapterIndex,
      html: '<p data-block="2">' + text + '</p>',
    } as ChapterRecord);
  }
  const next = await prepareReplacementState(
    book,
    { ...book, chapterIds: ['a', 'b', 'c'], chapterCount: 3 },
    state,
    5
  );
  const moved = { chapterId: 'c', chapterIndex: 2, charOffset: 9, blockIndex: 2 };
  expect(next).toMatchObject({
    pathHash: 'live',
    anchor: moved,
    bookmarks: [{ id: 'keep', createdAt: 1, anchor: { ...moved, updatedAt: 1 } }],
    bookmarkTombstones: { gone: 3 },
    perBookOverrides: { size: 18 },
  });
  expect(state.anchor).toEqual(anchor);
});

it('leaves missing context in cold EPUB untouched and does not populate the spine', async () => {
  const cold = {
    ...book,
    format: 'epub' as const,
    pathHash: 'cold',
    chapterIds: undefined,
    spineHrefs: ['intro'],
  };
  expect(await prepareReplacementState(book, cold, state)).toEqual(state);
  expect(await (await getFolioDB()).countFromIndex('chapters', 'by-pathHash', 'cold')).toBe(0);
});

it.each(['pdf', 'djvu'] as const)(
  'clamps physical pages in a shorter %s unless position already belongs to it',
  async (format) => {
    const old = { ...book, format, chapterIds: undefined, chapterCount: 9 };
    const next = { ...old, chapterCount: 3, contentHash: 'new' };
    const page = { ...anchor, chapterIndex: 7, chapterId: format + '-7' };
    const saved = {
      ...state,
      anchor: page,
      bookmarks: [{ ...state.bookmarks![0]!, anchor: page }],
    };
    const expected = { chapterIndex: 2, chapterId: format + '-2', globalPercent: 100 };
    expect(await prepareReplacementState(old, next, saved)).toMatchObject({
      anchor: expected,
      bookmarks: [{ anchor: expected }],
    });
    expect(
      await prepareReplacementState(old, next, { ...saved, positionContentHash: 'new' })
    ).toEqual(saved);
  }
);
