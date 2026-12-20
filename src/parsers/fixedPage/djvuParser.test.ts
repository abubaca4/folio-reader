// @vitest-environment node
import 'fake-indexeddb/auto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { setPlatformFileStore } from '@/platform';
import {
  clearFolioDBDataForTests,
  getBookMetadata,
  getBookState,
  IndexedDBFallbackFileStore,
  putBookMetadata,
  putBookState,
  updateCachedBookFields,
} from '@/storage/db';
import type { BookMetadata, BookStateRecord, TocItem } from '@/types/book';
import type { DjvuOutlineResult, DjvuRequest, DjvuResponse } from '@/workers/djvuProtocol';
import { remoteFixture } from '@/sync/replacement/cloudFixture';
import { DjvuParser } from './djvuParser';
import { openDjvu } from './djvuSource';
import { ensureLatestParserVersion } from '../refresh/cachedBook';

const store = new IndexedDBFallbackFileStore();

beforeEach(async () => {
  setPlatformFileStore(store);
  await clearFolioDBDataForTests();
});

afterEach(() => vi.unstubAllGlobals());

const oldBook: BookMetadata = {
  pathHash: 'scan',
  format: 'djvu',
  fileName: 'scan.djvu',
  relativePath: 'books/scan.djvu',
  title: 'Imported title',
  authors: ['Author'],
  genres: [],
  opfsKey: 'raw-scan',
  fileSize: 3,
  parserVersion: 5,
  chapterCount: 4,
  totalChars: 0,
  toc: [],
  isPinned: false,
  addedAt: 1,
  lastOpenedAt: 2,
  sourceId: 'cloud',
  sourceUri: 'remote-path',
  syncBookId: 'synced-book',
  remoteEtag: 'etag',
};
const anchor = {
  chapterIndex: 1,
  chapterId: 'page-1',
  blockIndex: 0,
  charOffset: 0,
  contextBefore: '',
  contextAfter: '',
  globalPercent: 25,
  updatedAt: 3,
};
const state: BookStateRecord = {
  pathHash: oldBook.pathHash,
  anchor,
  percent: 25,
  updatedAt: 3,
  bookmarks: [{ id: 'mark', anchor, label: 'Page 2', createdAt: 3 }],
};
const outline: TocItem[] = [
  {
    id: 'start',
    title: 'Chapter 1',
    chapterIndex: 1,
    children: [{ id: 'section', title: 'Section A', chapterIndex: 3, children: [] }],
  },
];

const sparse: TocItem[] = [];
sparse.length = 1;

function stubDjvuWorker(request: (data: DjvuRequest) => Promise<DjvuResponse | undefined>) {
  const terminate = vi.fn();
  vi.stubGlobal(
    'Worker',
    class {
      onmessage?: (event: { data: DjvuResponse }) => void;
      onerror?: (event: { message: string }) => void;
      terminate = terminate;
      constructor(url: URL) {
        if (!url.pathname.endsWith('/djvu.worker.ts')) throw new Error('Unexpected worker');
      }
      postMessage(data: DjvuRequest) {
        void request(data).then((response) => {
          if (response) this.onmessage?.({ data: response });
          else this.onerror?.({ message: 'Worker crashed' });
        });
      }
    }
  );
  return terminate;
}

it.each<DjvuOutlineResult>([
  { status: 'present', toc: outline },
  { status: 'absent', toc: [] },
  { status: 'malformed', toc: outline },
])(
  'refreshes a $status cached DjVu outline once and preserves the stored book and positions',
  async (result) => {
    const request = vi.fn(async (data: DjvuRequest): Promise<DjvuResponse> => {
      await updateCachedBookFields(oldBook.pathHash, { isPinned: true, lastOpenedAt: 4 });
      return { id: data.id, result };
    });
    stubDjvuWorker(request);
    const bytes = new Uint8Array([0x41, 0x54, 0x26]);
    await store.writeBytes(oldBook.opfsKey!, bytes);
    await putBookMetadata(oldBook);
    await putBookState(state);

    const updated = await ensureLatestParserVersion(oldBook);
    expect(updated).toEqual({
      ...oldBook,
      toc: result.toc,
      parserVersion: 6,
      isPinned: true,
      lastOpenedAt: 4,
    });
    expect(await getBookMetadata(oldBook.pathHash)).toEqual(updated);
    expect(await ensureLatestParserVersion(oldBook)).toEqual(updated);
    expect(request).toHaveBeenCalledTimes(1);
    expect(request.mock.calls[0]?.[0]).toMatchObject({ type: 'outline', numPages: 4 });
    expect(await getBookState(oldBook.pathHash)).toEqual(state);
    expect(new Uint8Array(await (await store.getFile(oldBook.opfsKey!))!.arrayBuffer())).toEqual(
      bytes
    );
  }
);

it.each([
  { checked: true, toc: outline, reads: 0 },
  { checked: true, toc: [], reads: 1 },
  { checked: false, toc: outline, reads: 1 },
  { checked: false, toc: [], reads: 1 },
  { checked: undefined, toc: outline, reads: 1 },
  { checked: undefined, toc: [], reads: 1 },
  {
    checked: true,
    toc: [{ ...outline[0]!, children: [{ ...outline[0]!.children[0]!, chapterIndex: 4 }] }],
    reads: 1,
  },
  { checked: true, toc: [{ ...outline[0]!, children: sparse }], reads: 1 },
])('migrates a v5 scan with checked=$checked in $reads outline reads', async (fixture) => {
  const book = { ...oldBook, toc: fixture.toc };
  if (fixture.checked !== undefined) book.djvuOutlineChecked = fixture.checked;
  const request = vi.fn(async ({ id }: DjvuRequest): Promise<DjvuResponse> => ({
    id,
    result: { status: 'absent', toc: [] },
  }));
  stubDjvuWorker(request);
  await store.writeBytes(book.opfsKey!, Uint8Array.of(1));
  await putBookMetadata(book);

  const upgraded = await ensureLatestParserVersion(book);
  expect(upgraded).toMatchObject({ parserVersion: 6, toc: fixture.reads ? [] : outline });
  expect(upgraded).not.toHaveProperty('djvuOutlineChecked');
  expect(await ensureLatestParserVersion(book)).toEqual(upgraded);
  expect(request).toHaveBeenCalledTimes(fixture.reads);
  if (fixture.reads)
    expect(request.mock.calls[0]?.[0]).toMatchObject({ type: 'outline', numPages: 4 });
});

it('leaves a validated v5 outline and version in place when its raw file is missing', async () => {
  const book = { ...oldBook, toc: outline, djvuOutlineChecked: true };
  await putBookMetadata(book);
  expect(await ensureLatestParserVersion(book)).toEqual(book);
  expect(await getBookMetadata(book.pathHash)).toEqual(book);
});

it('retains a source update published while the worker reads the v5 outline', async () => {
  const book = { ...oldBook, remoteEtag: 'previous' };
  const winner = { ...book, remoteEtag: 'changed' };
  const request = vi.fn(async ({ id }: DjvuRequest): Promise<DjvuResponse> => {
    await putBookMetadata(winner);
    return { id, result: { status: 'present', toc: outline } };
  });
  stubDjvuWorker(request);
  await store.writeBytes(book.opfsKey!, Uint8Array.of(1));
  await putBookMetadata(book);

  expect(await ensureLatestParserVersion(book)).toEqual(winner);
  expect(await getBookMetadata(book.pathHash)).toEqual(winner);
  expect(request).toHaveBeenCalledOnce();
});

it.each([5, 4, undefined])(
  'retains a prior outline and reading state after a transient failure at version %s',
  async (parserVersion) => {
    const book = { ...oldBook, parserVersion, toc: outline };
    const request = vi.fn(async (data: DjvuRequest): Promise<DjvuResponse | undefined> => {
      if (data.type === 'open') return { id: data.id, result: book.chapterCount };
    });
    const terminate = stubDjvuWorker(request);
    await store.writeBytes(book.opfsKey!, new Uint8Array([0x41, 0x54, 0x26]));
    await putBookMetadata(book);
    await putBookState(state);

    const onFailure = vi.fn();
    expect(await ensureLatestParserVersion(book, { onFailure })).toEqual(book);
    expect(await getBookMetadata(book.pathHash)).toEqual(book);
    expect(await getBookState(book.pathHash)).toEqual(state);
    expect(onFailure).toHaveBeenCalledOnce();
    expect(terminate).toHaveBeenCalledOnce();
    expect(request.mock.calls.map(([data]) => data.type)).toEqual(
      parserVersion === 5 ? ['outline'] : ['open', 'outline']
    );

    request.mockImplementation(async (data) => ({
      id: data.id,
      result: data.type === 'open' ? book.chapterCount : { status: 'present', toc: outline },
    }));
    expect(await ensureLatestParserVersion(book)).toMatchObject({
      parserVersion: 6,
      toc: outline,
    });
    expect(await getBookMetadata(book.pathHash)).not.toHaveProperty('djvuOutlineChecked');
  }
);

it('keeps a fresh scan usable with optional OCR when the outline read fails transiently', async () => {
  const ocr = { plain: 'Scan text', zones: [] };
  const terminate = stubDjvuWorker(async ({ id, type }) => {
    switch (type) {
      case 'open':
        return { id, result: 1 };
      case 'page':
        return { id, result: { width: 100, height: 80, dpi: 300 } };
      case 'text':
        return { id, result: ocr };
      default:
        return { id, error: 'Read failed' };
    }
  });
  const blob = new Blob(['scan']);
  await store.writeBytes(oldBook.opfsKey!, new Uint8Array(await blob.arrayBuffer()));
  const book = await new DjvuParser().ingest({ ...oldBook, blob });
  expect(await getBookMetadata(book.pathHash)).toMatchObject({
    chapterCount: 1,
    toc: [],
  });
  expect(book).not.toHaveProperty('parserVersion');
  expect(book).not.toHaveProperty('djvuOutlineChecked');
  const document = await openDjvu(blob);
  try {
    const page = await document.getPage(1);
    expect(page).toMatchObject({ width: 100, height: 80 });
    expect(await page.getText()).toEqual(ocr);
  } finally {
    document.destroy();
  }
  expect(terminate).toHaveBeenCalledTimes(2);
});

it('terminates the DjVu worker on a failed open', async () => {
  const terminate = stubDjvuWorker(async ({ id }) => ({ id, error: 'Invalid document' }));
  await expect(new DjvuParser().ingest({ ...oldBook, blob: new Blob(['bad']) })).rejects.toThrow(
    'Invalid document'
  );
  expect(terminate).toHaveBeenCalledOnce();
  expect(await getBookMetadata(oldBook.pathHash)).toBeUndefined();
});

it.each([5, 6])(
  'recovers a version %s cloud scan when its raw file disappears',
  async (version) => {
    let failOutline = false;
    stubDjvuWorker(async ({ id, type }) => {
      if (type === 'open') return { id, result: 4 };
      if (failOutline) return { id, error: 'Read failed' };
      return { id, result: { status: 'present', toc: outline } };
    });
    const remote = remoteFixture('scan.djvu');
    remote.replace('original scan');
    const first = await remote.open();
    if (first.kind !== 'book') throw new Error('Expected book');
    expect(first.metadata.parserVersion).toBe(6);
    expect(first.metadata).not.toHaveProperty('djvuOutlineChecked');
    const metadata = { ...first.metadata, parserVersion: version };
    await putBookMetadata(metadata);
    await putBookState({ ...state, pathHash: metadata.pathHash });

    failOutline = true;
    remote.replace('revised scan');
    expect(await remote.open()).toMatchObject({ fromCache: true, metadata });
    expect(await getBookMetadata(metadata.pathHash)).toEqual(metadata);
    expect(await getBookState(metadata.pathHash)).toEqual({
      ...state,
      pathHash: metadata.pathHash,
    });
    expect(await store.listKeys()).toEqual([metadata.opfsKey]);

    await store.deleteFile(metadata.opfsKey!);
    const recovered = await remote.open();
    expect(recovered).toMatchObject({
      fromCache: false,
      metadata: { pathHash: metadata.pathHash, chapterCount: 4, toc: [] },
    });
    if (recovered.kind !== 'book') throw new Error('Expected recovered book');
    expect(recovered.metadata.parserVersion).toBeUndefined();
    expect(recovered.metadata).not.toHaveProperty('djvuOutlineChecked');
    expect(recovered.metadata.opfsKey).not.toBe(metadata.opfsKey);
    expect(await getBookState(metadata.pathHash)).toMatchObject({
      anchor: { chapterIndex: 1 },
      bookmarks: [{ id: 'mark', anchor: { chapterIndex: 1 }, label: 'Page 2' }],
    });

    failOutline = false;
    expect(await ensureLatestParserVersion(recovered.metadata)).toMatchObject({
      pathHash: metadata.pathHash,
      chapterCount: 4,
      parserVersion: 6,
      toc: outline,
    });
  }
);
