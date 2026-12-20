// @vitest-environment node
import 'fake-indexeddb/auto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  getBookMetadata,
  getChapter,
  putBookMetadata,
  clearFolioDBDataForTests,
  IndexedDBFallbackFileStore,
  listBooks,
  putChaptersBatch,
} from '@/storage/db';
import { setPlatformFileStore } from '@/platform';
import { stageBookReplacement } from '@/sync/bookReplacement';
import type { WorkerInboundMessage } from '@/workers/parserProtocol';
import { importBookFromOpfsFile } from '../import/client';

const book = {
  fileName: 'old.fb2',
  format: 'fb2' as const,
  pathHash: 'active',
  relativePath: 'old.fb2',
  opfsKey: 'old',
  title: 'old',
  authors: [],
  genres: [],
  fileSize: 8,
  chapterCount: 1,
  totalChars: 1,
  toc: [],
  isPinned: false,
  addedAt: 1,
  lastOpenedAt: 1,
};
const store = new IndexedDBFallbackFileStore();

vi.mock('@/storage/db', { spy: true });

beforeEach(async () => {
  await clearFolioDBDataForTests();
  setPlatformFileStore(store);
  await putBookMetadata(book);
});
afterEach(() => vi.unstubAllGlobals());

it('discards written chapters for an invalid FB2 root and preserves the active edition', async () => {
  const xml = '<Invalid><body>' + '<section><p>Text</p></section>'.repeat(12) + '</body></Invalid>';
  const bytes = new TextEncoder().encode(xml);
  const write = vi.mocked(putChaptersBatch);
  write.mockClear();
  await expect(
    stageBookReplacement({
      book,
      fileStore: store,
      write: (key) => store.writeBytes(key, bytes),
    })
  ).rejects.toThrow('Expected a FictionBook document');

  expect(write).toHaveBeenCalledOnce();
  const stagePath = write.mock.calls[0]?.[0][0]?.pathHash;
  expect(stagePath).toBeTruthy();
  expect(await getChapter(stagePath!, 0)).toBeUndefined();
  expect(await listBooks()).toEqual([book]);
  expect(await store.listKeys()).toEqual([]);
});

it.each([true, false])(
  'keeps a fallback stage private until publication, cancel=%s',
  async (cancel) => {
    const controller = new AbortController();
    const progress: number[] = [];
    const data = new TextEncoder().encode(
      '<FictionBook><body><section><p>Fresh</p></section></body></FictionBook>'
    );
    const job = stageBookReplacement({
      book,
      fileStore: store,
      signal: controller.signal,
      write: (key) => store.writeBytes(key, data),
      onProgress: (event) => {
        progress.push(event.percent);
        if (cancel) controller.abort();
      },
    });
    if (cancel) {
      await expect(job).rejects.toMatchObject({ name: 'AbortError' });
      expect(await store.listKeys()).toEqual([]);
      expect(await getBookMetadata(book.pathHash)).toEqual(book);
      return;
    }
    const stage = await job;
    expect(await listBooks()).toEqual([book]);
    expect(progress).not.toContain(100);
    await stage.commit((parsed) => parsed);
    expect(progress.at(-1)).toBe(100);
    expect((await getBookMetadata(book.pathHash))?.opfsKey).toBe(stage.metadata.opfsKey);
  }
);

it('routes cancellation to the right ingest and waits for the worker reply', async () => {
  const requests: WorkerInboundMessage[] = [];
  const events = new EventTarget();
  vi.stubGlobal(
    'Worker',
    class {
      constructor() {
        return events;
      }
    }
  );
  Object.assign(events, { postMessage: (job: WorkerInboundMessage) => requests.push(job) });
  const start = (signal?: AbortSignal) =>
    importBookFromOpfsFile({ ...book, stageHash: crypto.randomUUID(), signal, staged: true });
  const controller = new AbortController();
  const first = start(controller.signal);
  const second = start();
  await vi.waitFor(() => expect(requests).toHaveLength(2));
  controller.abort();
  expect(requests[2]).toEqual({ id: requests[0]!.id, type: 'cancel-ingest' });
  const reply = (index: number, data: object) =>
    events.dispatchEvent(
      new MessageEvent('message', { data: { id: requests[index]!.id, ...data } })
    );
  reply(1, { type: 'result', result: { kind: 'book', metadata: book } });
  reply(0, { type: 'error', message: 'cancelled', name: 'AbortError' });
  await expect(first).rejects.toBeInstanceOf(DOMException);
  await expect(second).resolves.toMatchObject({ kind: 'book' });
});
