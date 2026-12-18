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
import type { DjvuRequest, DjvuResponse } from '@/workers/djvuProtocol';
import { ensureLatestParserVersion, needsParserRefresh } from './parserClient';
import { PARSER_VERSION } from './registry';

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
  parserVersion: PARSER_VERSION,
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

it.each([{ toc: outline }, { toc: [] }])(
  'refreshes a cached DjVu outline once and preserves the stored book and positions ($toc.length items)',
  async ({ toc }) => {
    const request = vi.fn(async (data: DjvuRequest): Promise<DjvuResponse> => {
      await updateCachedBookFields(oldBook.pathHash, { isPinned: true, lastOpenedAt: 4 });
      return { id: data.id, result: toc };
    });
    vi.stubGlobal(
      'Worker',
      class {
        onmessage?: (event: { data: DjvuResponse }) => void;
        postMessage(data: DjvuRequest) {
          void request(data).then((response) => this.onmessage?.({ data: response }));
        }
        terminate() {}
      }
    );
    const bytes = new Uint8Array([0x41, 0x54, 0x26]);
    await store.writeBytes(oldBook.opfsKey!, bytes);
    await putBookMetadata(oldBook);
    await putBookState(state);

    expect(needsParserRefresh(oldBook)).toBe(true);
    const updated = await ensureLatestParserVersion(oldBook);
    expect(updated).toEqual({
      ...oldBook,
      toc,
      djvuOutlineChecked: true,
      isPinned: true,
      lastOpenedAt: 4,
    });
    expect(await getBookMetadata(oldBook.pathHash)).toEqual(updated);
    expect(needsParserRefresh(updated)).toBe(false);
    expect(await ensureLatestParserVersion(oldBook)).toEqual(updated);
    expect(request).toHaveBeenCalledTimes(1);
    expect(request.mock.calls[0]?.[0]).toMatchObject({ type: 'outline', numPages: 4 });
    expect(await getBookState(oldBook.pathHash)).toEqual(state);
    expect(new Uint8Array(await (await store.getFile(oldBook.opfsKey!))!.arrayBuffer())).toEqual(
      bytes
    );
  }
);
