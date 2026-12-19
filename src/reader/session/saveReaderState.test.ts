import 'fake-indexeddb/auto';
import { expect, it } from 'vitest';
import { getBookState, getFolioDB, putBookMetadata, putBookState } from '@/storage/db';
import type { BookMetadata } from '@/types/book';
import { saveReaderState } from './saveReaderState';

it.each(['replaced', 'evicted'])(
  'discards a deferred save once its edition is %s',
  async (outcome) => {
    const pathHash = `save-${outcome}`;
    const old: BookMetadata = {
      pathHash,
      relativePath: 'old.fb2',
      fileName: 'old.fb2',
      title: 'Old',
      authors: [],
      genres: [],
      format: 'fb2',
      opfsKey: 'raw',
      parserVersion: 5,
      cacheGeneration: 'old',
      addedAt: 1,
      lastOpenedAt: 1,
      fileSize: 1,
      totalChars: 1,
      chapterCount: 1,
      toc: [],
      isPinned: false,
    };
    const saved = { pathHash, updatedAt: 1, percent: 60 };
    await putBookMetadata(old);
    await putBookState(saved);
    const db = await getFolioDB();
    const tx = db.transaction('books', 'readwrite');
    const switchEdition =
      outcome === 'replaced'
        ? tx.store.put({ ...old, cacheGeneration: 'new' })
        : tx.store.delete(pathHash);
    const lateSave = saveReaderState(old, { ...saved, updatedAt: 2, percent: 10 }, true);
    await switchEdition;
    await tx.done;
    await expect(lateSave).resolves.toBe(false);
    expect(await getBookState(pathHash)).toEqual(saved);
  }
);
