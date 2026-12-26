import 'fake-indexeddb/auto';
import { h, render } from 'preact';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  clearFolioDBDataForTests,
  putBookMetadata,
  putBookState,
  putPersistedProgressIndex,
} from '@/storage';
import type { BookMetadata } from '@/types/book';
import { formatShortDate, LibraryView } from '../LibraryView';

let host: HTMLDivElement;
beforeEach(async () => {
  await clearFolioDBDataForTests();
  host = document.body.appendChild(document.createElement('div'));
});
afterEach(() => {
  render(null, host);
  host.remove();
});

it('orders cached and cloud-only Recent by opens independently of progress and metadata', async () => {
  const cachedOpen = new Date(2025, 0, 10).getTime();
  const syncedOpen = new Date(2025, 0, 12).getTime();
  const legacyOpen = new Date(2025, 0, 11).getTime();
  const newerState = new Date(2025, 0, 15).getTime();
  const newerMeta = new Date(2025, 0, 16).getTime();
  const cached: BookMetadata = {
    contentHash: 'recent-cached-hash',
    pathHash: 'recent-cached',
    relativePath: 'local/Cached.fb2',
    fileName: 'Cached.fb2',
    format: 'fb2',
    title: 'Cached',
    authors: [],
    genres: [],
    toc: [],
    parserVersion: 1,
    chapterCount: 1,
    totalChars: 100,
    fileSize: 1024,
    addedAt: cachedOpen,
    lastOpenedAt: cachedOpen,
    isPinned: false,
  };
  const cacheOnly: BookMetadata = {
    ...cached,
    pathHash: 'recent-cache-only',
    relativePath: 'local/Cache-only.fb2',
    contentHash: 'recent-cache-only-hash',
    fileName: 'Cache-only.fb2',
    lastOpenedAt: 0,
    cachedWithoutReading: true,
  };
  await putBookMetadata(cached);
  await putBookMetadata(cacheOnly);
  await putBookState({ pathHash: cached.pathHash, updatedAt: newerState - 1, percent: 30 });
  await putBookState({ pathHash: cacheOnly.pathHash, updatedAt: newerState, percent: 10 });
  await putPersistedProgressIndex([
    {
      bookId: 'cached',
      contentHash: cached.contentHash!,
      fileName: cached.fileName,
      pathSuffix: cached.relativePath,
      p: 40,
      t: newerMeta,
      stateUpdatedAt: newerState,
      lastOpenedAt: cachedOpen - 1,
    },
    {
      bookId: 'synced',
      contentHash: 'synced-hash',
      fileName: 'Synced.fb2',
      pathSuffix: 'Synced.fb2',
      p: 50,
      t: newerMeta,
      stateUpdatedAt: newerState,
      lastOpenedAt: syncedOpen,
    },
    {
      bookId: 'legacy',
      contentHash: 'legacy-hash',
      fileName: 'Legacy.fb2',
      pathSuffix: 'Legacy.fb2',
      p: 60,
      t: legacyOpen,
    },
  ]);

  render(h(LibraryView, {}), host);
  const rows = await vi.waitFor(() => {
    const recent = Array.from(host.querySelectorAll('[data-testid^="book-row-"]'));
    expect(recent.map((row) => row.getAttribute('data-testid'))).toEqual([
      'book-row-cloud:synced',
      'book-row-cloud:legacy',
      'book-row-recent-cached',
    ]);
    return recent;
  });
  expect(rows[0]?.textContent).toContain(formatShortDate(syncedOpen));
  expect(rows[1]?.textContent).toContain(formatShortDate(legacyOpen));
  expect(rows[2]?.textContent).toContain(formatShortDate(cachedOpen));
  expect(rows[2]?.textContent).toContain('40%');
});
