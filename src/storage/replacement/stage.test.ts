// @vitest-environment node
import 'fake-indexeddb/auto';
import { beforeEach, it, expect, vi } from 'vitest';
import {
  IndexedDBFallbackFileStore,
  clearFolioDBDataForTests,
  putBookMetadata,
  listBooks,
  putFootnotesBatch,
  getFootnote,
  getBookMetadata,
} from '../db';
import { beginStage, recoverStages, protectedOwners } from './stage';

const store = new IndexedDBFallbackFileStore();
const target = {
  format: 'fb2' as const,
  fileName: 'a.fb2',
  pathHash: 'one',
  relativePath: 'outer.zip::a.fb2',
  opfsKey: 'outer',
  chapterCount: 1,
  title: 'One',
  authors: [],
  genres: [],
  toc: [],
  totalChars: 1,
  fileSize: 1,
  isPinned: false,
  lastOpenedAt: 1,
  addedAt: 1,
};
const source = { fileName: 'outer.zip' };
beforeEach(async () => {
  await clearFolioDBDataForTests();
  await store.writeBytes('outer', Uint8Array.of(1));
  await putBookMetadata(target);
  await putBookMetadata({ ...target, pathHash: 'two', relativePath: 'outer.zip::b.fb2' });
});

it('borrows a shared ZIP without writing it or releasing either owner', async () => {
  const stage = await beginStage(store, target, { ...source, borrowedKey: 'outer' });
  expect(stage.opfsKey).toBe('outer');
  expect(await listBooks()).toHaveLength(2);
  await stage.discard();
  expect(await protectedOwners(target)).toEqual(['one', 'two']);
  expect(await store.listKeys()).toEqual(['outer']);
});

it('discards only its own incomplete attempt before member resolution', async () => {
  const stage = await beginStage(store, target, source);
  await store.writeBytes(stage.opfsKey, Uint8Array.of(2));
  await stage.discard();
  await stage.discard();
  expect(await store.listKeys()).toEqual(['outer']);
  expect(await getBookMetadata(stage.pathHash)).toBeUndefined();
});

it('recovers abandoned writes after worker loss while another tab holds its lock', async () => {
  const active = new Set<string>();
  const locks = {
    request: vi.fn(
      async (key: string, options: unknown, callback?: (lock: object | null) => Promise<void>) => {
        if (callback) return callback(active.has(key) ? null : {});
        active.add(key);
        try {
          await (options as () => Promise<void>)();
        } finally {
          active.delete(key);
        }
      }
    ),
  } as unknown as LockManager;
  const live = await beginStage(store, target, source, locks);
  const orphan = await beginStage(store, target, source, locks);
  await store.writeBytes(orphan.opfsKey, Uint8Array.of(2));
  await putFootnotesBatch(
    [live, orphan].map(({ pathHash }) => ({ pathHash, noteId: 'n', html: 'partial' }))
  );
  orphan.release();
  await recoverStages(store, locks);
  expect(await getFootnote(orphan.pathHash, 'n')).toBeUndefined();
  expect(await getFootnote(live.pathHash, 'n')).toBeDefined();
  expect(await store.listKeys()).toEqual(['outer']);
  await live.discard();
});
