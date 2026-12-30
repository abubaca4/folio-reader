import 'fake-indexeddb/auto';
import { BlobWriter, TextReader, ZipWriter } from '@zip.js/zip.js';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  clearFolioDBDataForTests,
  getAsset,
  deleteBookContentData,
  getFootnote,
  getChapter,
  IndexedDBFallbackFileStore,
  putChaptersBatch,
  putBookMetadata,
} from '@/storage/db';
import type { BookMetadata } from '@/types/book';
import type { WorkerInboundMessage, WorkerOutboundMessage } from '@/workers/parserProtocol';
import { searchBook } from '@/reader/bookSearch';
import { loadBookChapter, prefetchAdjacentChapters } from '@/reader/chapterLoader';
import { buildChapterMetrics } from '@/reader/chapterMetrics';

const spine = ['0.xhtml', '1.xhtml', '2.xhtml', '3.xhtml'];
const book: BookMetadata = {
  format: 'epub',
  pathHash: 'worker-book',
  relativePath: 'book.epub',
  fileName: 'book.epub',
  opfsKey: 'book',
  title: 'Book',
  authors: [],
  genres: [],
  fileSize: 123,
  chapterCount: spine.length,
  totalChars: 50,
  addedAt: 1,
  lastOpenedAt: 1,
  isPinned: false,
  toc: [],
  spineHrefs: spine,
};
const store = new IndexedDBFallbackFileStore();
const requests: WorkerInboundMessage[] = [];
let dispatchReply: (event: MessageEvent) => void;
let receive: (event: { data: WorkerInboundMessage }) => Promise<void>;
const scope = {
  location: globalThis.location,
  set onmessage(handler: typeof receive) {
    receive = handler;
  },
  postMessage(data: WorkerOutboundMessage) {
    dispatchReply(new MessageEvent('message', { data: structuredClone(data) }));
  },
};
class WorkerPort extends EventTarget {
  constructor() {
    super();
    dispatchReply = (event) => this.dispatchEvent(event);
  }
  postMessage(data: WorkerInboundMessage) {
    requests.push(structuredClone(data));
    void receive({ data: requests[requests.length - 1]! });
  }
}

async function installArchive() {
  const zip = new ZipWriter(new BlobWriter(), { useWebWorkers: false });
  for (const [i, href] of spine.entries()) {
    await zip.add(
      href,
      new TextReader(
        `<html><body><p>First</p><p>A &amp; B: <em>need</em>le ${i}.</p><img src="${i}.png"/></body></html>`
      )
    );
    await zip.add(`${i}.png`, new TextReader('image'));
  }
  await store.writeFromStream('book', (await zip.close()).stream());
}

beforeEach(async () => {
  requests.length = 0;
  vi.stubGlobal('self', scope);
  vi.stubGlobal('Worker', WorkerPort);
  await import('@/workers/parser.worker');
  await clearFolioDBDataForTests();
  await putBookMetadata(book);
});
afterEach(() => vi.unstubAllGlobals());

it('joins prefetch and visible loads, keeps only the latest waiting neighbor, and serves warm chapters from IDB', async () => {
  await installArchive();
  prefetchAdjacentChapters(book, 0); // chapter 1 already in flight
  const foreground = loadBookChapter({ ...book }, 1);
  expect(loadBookChapter(book, 1)).toBe(foreground);
  prefetchAdjacentChapters(book, 1); // replaced before extraction
  prefetchAdjacentChapters(book, 2);
  expect((await foreground)?.html).toContain('data-asset="1.png"');
  await vi.waitFor(async () => expect(await getChapter(book.pathHash, 3)).toBeDefined());
  expect(await loadBookChapter(book, 1)).toEqual(await getChapter(book.pathHash, 1));
  expect(requests.map((job) => job.type === 'chapter' && job.payload.chapterIndex)).toEqual([1, 3]);
  expect(await getAsset(book.pathHash, '1.png')).toBeDefined();
  expect(await getAsset(book.pathHash, '2.png')).toBeUndefined();
});

it('isolates editions and clears rejected chapter requests so an OPFS retry can succeed', async () => {
  const a = loadBookChapter({ ...book, contentHash: 'old' }, 0);
  const b = loadBookChapter({ ...book, contentHash: 'new' }, 0);
  expect(a).not.toBe(b);
  const failed = await Promise.allSettled([a, b]);
  expect(failed.map((x) => x.status)).toEqual(['rejected', 'rejected']);
  expect(requests.map((job) => job.type)).toEqual(['chapter', 'chapter']);
  await installArchive();
  await putBookMetadata({ ...book, contentHash: 'new' });
  expect(await loadBookChapter({ ...book, contentHash: 'new' }, 0)).toBeDefined();
  expect(requests).toHaveLength(3);
});

it('runs a text-only worker search with navigable offsets and cancels that search by job ID', async () => {
  await installArchive();
  const controller = new AbortController();
  const progress = vi.fn(() => controller.abort());
  const found = await searchBook({
    book,
    metrics: buildChapterMetrics(book),
    query: 'Needle',
    fromBeginning: false,
    currentChapterIndex: 2,
    onProgress: progress,
    signal: controller.signal,
  });
  expect(found).toHaveLength(1);
  expect(found[0]).toMatchObject({
    chapterIndex: 2,
    blockIndex: 1,
    charOffset: 7,
    matchText: 'needle',
  });
  expect(requests.map((job) => job.type)).toEqual(['search', 'cancel-search']);
  expect(requests[1]?.id).toBe(requests[0]?.id);
  expect(progress).toHaveBeenCalledWith(1, 4);
  expect(await getChapter(book.pathHash, 2)).toBeUndefined();
  expect(await getAsset(book.pathHash, '2.png')).toBeUndefined();
});

it('dispatches FB2 search to the worker without requiring a raw archive', async () => {
  await putChaptersBatch([
    {
      pathHash: book.pathHash,
      chapterIndex: 0,
      chapterId: 'intro',
      title: 'Intro',
      html: '<div><p data-block="3">Word &lt;one&gt;</p></div>',
      charCount: 10,
      cumulativeCharOffset: 0,
      blockCount: 1,
    },
  ]);
  const fb2: BookMetadata = { ...book, format: 'fb2', chapterCount: 1, opfsKey: undefined };
  const found = await searchBook({
    book: fb2,
    metrics: buildChapterMetrics(fb2),
    query: '<one>',
    fromBeginning: true,
    currentChapterIndex: 0,
  });
  expect(requests.map((job) => job.type)).toEqual(['search']);
  expect(found[0]).toMatchObject({ blockIndex: 3, charOffset: 5, matchText: '<one>' });
});

it('loads and caches only the requested chapter and searches without Worker support', async () => {
  vi.stubGlobal('Worker', undefined);
  await installArchive();
  expect((await loadBookChapter(book, 0))?.html).toContain('data-block="1"');
  expect(await getChapter(book.pathHash, 0)).toBeDefined();
  const found = await searchBook({
    book,
    metrics: buildChapterMetrics(book),
    query: 'needle',
    fromBeginning: true,
    currentChapterIndex: 1,
    maxResults: 2,
  });
  expect(found.map((m) => [m.chapterIndex, m.blockIndex, m.charOffset])).toEqual([
    [0, 1, 7],
    [1, 1, 7],
  ]);
  expect(await getAsset(book.pathHash, '1.png')).toBeUndefined();
  expect(requests).toEqual([]);
});

it.each(['upgrade', 'repair', 'eviction'])(
  'rejects delayed EPUB images and chapters after %s',
  async (change) => {
    await installArchive();
    const { loadEpubChapter } = await import('@/parsers/epub/chapter');
    const read = store.getFile.bind(store);
    const late = vi.spyOn(store, 'getFile').mockImplementationOnce(async (key) => {
      const blob = await read(key);
      if (change === 'eviction') await deleteBookContentData(book.pathHash);
      else
        await putBookMetadata(
          change === 'upgrade'
            ? { ...book, parserVersion: (book.parserVersion ?? 0) + 1 }
            : { ...book, cacheGeneration: 'repair' }
        );
      return blob;
    });
    try {
      await expect(loadEpubChapter(book, 0, store)).rejects.toMatchObject({ name: 'AbortError' });
      expect(await getAsset(book.pathHash, '0.png')).toBeUndefined();
      expect(await getChapter(book.pathHash, 0)).toBeUndefined();
      const { publishDeferred } = await import('@/storage/replacement/deferred');
      await expect(
        publishDeferred(book, {
          chapter: {
            pathHash: book.pathHash,
            chapterIndex: 0,
          } as import('@/types/book').ChapterRecord,
          notes: [{ pathHash: book.pathHash, noteId: 'late', html: 'stale' }],
        })
      ).rejects.toMatchObject({ name: 'AbortError' });
      expect(await getFootnote(book.pathHash, 'late')).toBeUndefined();
    } finally {
      late.mockRestore();
    }
  }
);
