// @vitest-environment node
import 'fake-indexeddb/auto';
import { beforeEach, expect, it } from 'vitest';
import type { BookMetadata } from '@/types/book';
import {
  clearFolioDBDataForTests,
  deleteBookContentData,
  getBookMetadata,
  getBookState,
  getChapter,
  getFootnote,
  getAsset,
  putBookMetadata,
  putBookState,
  putChaptersBatch,
  putAssetsBatch,
  putFootnotesBatch,
  updateCachedBookFields,
} from '../db';
import { commitBookReplacement } from './commit';

const original: BookMetadata = {
  pathHash: 'target',
  relativePath: 't.fb2',
  fileName: 't.fb2',
  fileSize: 50,
  format: 'fb2',
  opfsKey: 'shared',
  title: 'old',
  authors: [],
  genres: [],
  chapterCount: 1,
  totalChars: 3,
  toc: [],
  addedAt: 1,
  lastOpenedAt: 2,
  isPinned: false,
  parserVersion: 5,
};
const staged = { ...original, pathHash: 'pending', title: 'new' };
const state = { pathHash: 'target', updatedAt: 10, percent: 35 };
const change = { expected: state, next: { ...state, percent: 18 } };
const identity = (parsed: BookMetadata) => parsed;

async function seed(book: BookMetadata) {
  const { pathHash, title } = book;
  await putBookMetadata(book);
  await putChaptersBatch([
    {
      pathHash,
      chapterIndex: 0,
      chapterId: 'start',
      title,
      html: title,
      charCount: 3,
      cumulativeCharOffset: 0,
      blockCount: 1,
    },
  ]);
  await putFootnotesBatch([{ pathHash, noteId: 'note', html: title }]);
  await putAssetsBatch([
    { pathHash, assetId: 'pic', mimeType: 'image/png', blob: new Blob([title]) },
  ]);
}

async function expectRows(key: string, title: string) {
  expect((await getBookMetadata(key))?.title).toBe(title);
  expect((await getChapter(key, 0))?.html).toBe(title);
  expect((await getFootnote(key, 'note'))?.html).toBe(title);
  expect(await (await getAsset(key, 'pic'))?.blob.text()).toBe(title);
}

beforeEach(async () => {
  await clearFolioDBDataForTests();
  await seed(original);
  await seed(staged);
  await putBookState(state);
});

it('serializes two jobs on identical bytes while preserving a concurrent pin and touch', async () => {
  await seed({ ...staged, pathHash: 'second', title: 'late' });
  await updateCachedBookFields('target', { isPinned: true, lastOpenedAt: 15 });
  const [winner, loser] = await Promise.allSettled([
    commitBookReplacement(original, staged, identity, undefined, false, change),
    commitBookReplacement(original, { ...staged, pathHash: 'second' }, identity),
  ]);
  expect(winner).toMatchObject({
    status: 'fulfilled',
    value: {
      releasedKey: undefined,
      metadata: { cacheGeneration: expect.any(String), lastOpenedAt: 15, isPinned: true },
    },
  });
  expect(loser).toMatchObject({ status: 'rejected', reason: { name: 'AbortError' } });
  await expectRows('target', 'new');
  expect(await getBookMetadata('pending')).toBeUndefined();
  expect(await getBookState('target')).toEqual(change.next);
});

it.each([
  { parserVersion: 6 },
  { cacheGeneration: 'recreated' },
  { sourceUri: 'other' },
  { textEncodingUpdatedAt: 10 },
])('rejects a changed edition %o', async (fields) => {
  await deleteBookContentData('target');
  await seed({ ...original, ...fields });
  await expect(commitBookReplacement(original, staged, identity)).rejects.toMatchObject({
    name: 'AbortError',
  });
  await expectRows('target', 'old');
});

it('rejects a downgrade even with a matching snapshot', async () => {
  await expect(
    commitBookReplacement(original, { ...staged, parserVersion: 4 }, identity)
  ).rejects.toMatchObject({ name: 'AbortError' });
  await expectRows('target', 'old');
});

it('leaves concurrent reading progress untouched', async () => {
  const latest = { ...state, percent: 99 };
  await putBookState(latest);
  await expect(
    commitBookReplacement(original, staged, identity, undefined, false, change)
  ).rejects.toMatchObject({ name: 'AbortError' });
  expect(await getBookState('target')).toEqual(latest);
  await expectRows('target', 'old');
});

it('rolls back state and every derived store on a late metadata clone failure', async () => {
  await expect(
    commitBookReplacement(
      original,
      staged,
      (book) => ({ ...book, invalid: () => {} }),
      undefined,
      false,
      change
    )
  ).rejects.toMatchObject({ name: 'DataCloneError' });
  await expectRows('target', 'old');
  await expectRows('pending', 'new');
  expect(await getBookState('target')).toEqual(state);
});

it('aborts a transaction during publication', async () => {
  const controller = new AbortController();
  await expect(
    commitBookReplacement(
      original,
      staged,
      (book) => {
        controller.abort();
        return book;
      },
      controller.signal
    )
  ).rejects.toMatchObject({ name: 'AbortError' });
  await expectRows('target', 'old');
});

it.each([false, true])(
  'releases replaced bytes only for the last owner, sibling %s',
  async (sibling) => {
    if (sibling) await seed({ ...original, pathHash: 'sibling' });
    const result = await commitBookReplacement(
      original,
      { ...staged, opfsKey: 'new-key' },
      identity
    );
    expect(result.releasedKey).toBe(sibling ? undefined : 'shared');
    if (sibling) await expectRows('sibling', 'old');
  }
);
