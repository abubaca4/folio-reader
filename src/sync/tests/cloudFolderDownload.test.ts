import { describe, expect, it, vi } from 'vitest';
import type { BookSourceProvider, CloudFileEntry } from '@/storage/providers';
import { downloadCloudFolderBooks, listCloudFolderBooks } from '../cloudFolderDownload';

const makeEntry = (relativePath: string, isFolder = false): CloudFileEntry => ({
  id: relativePath,
  relativePath,
  name: relativePath.split('/').at(-1)!,
  isFolder,
  mtime: 0,
  size: 0,
});

describe('folder downloads', () => {
  it('only scans nested folders on request and deduplicates by full case-sensitive path', async () => {
    const listDirectory = vi.fn(async (path) =>
      path === 'Series'
        ? [
            makeEntry('Series/Fantasy', true),
            makeEntry('Series/Book.fb2'),
            makeEntry('Series/book.fb2'),
            makeEntry('Series/Book.fb2'),
            makeEntry('Series/archive.7z'),
          ]
        : [makeEntry('Series/Fantasy/Book.epub'), makeEntry('Series', true)]
    );
    const provider = { listDirectory } as unknown as BookSourceProvider;
    const { signal } = new AbortController();
    const standard = await listCloudFolderBooks(provider, 'Series', false, signal);
    expect(standard.hasSubfolders).toBe(true);
    expect(standard.entries.map((book) => book.name)).toEqual(['Book.fb2', 'book.fb2']);
    expect(listDirectory).toHaveBeenCalledTimes(1);
    const recursive = await listCloudFolderBooks(provider, 'Series', true, signal);
    expect(recursive.entries.map((book) => book.relativePath)).toEqual([
      'Series/Book.fb2',
      'Series/book.fb2',
      'Series/Fantasy/Book.epub',
    ]);
  });

  it('binds the scan to the managed account across directory requests and later downloads', async () => {
    let account = 'reader';
    const provider = {
      providerType: 'webdav',
      sourceId: 'webdav:nas',
      getAccountLabel: () => account,
      listDirectory: vi.fn(async () => [makeEntry('Books/Novel.fb2')]),
    } as unknown as BookSourceProvider;
    const { signal } = new AbortController();
    const plan = await listCloudFolderBooks(provider, 'Books', false, signal);
    expect(plan.validateAccount()).toBe(true);
    account = 'other';
    expect(plan.validateAccount()).toBe(false);
    vi.mocked(provider.listDirectory).mockImplementationOnce(async () => {
      account = 'reader';
      return [makeEntry('Books/Novel.fb2')];
    });
    await expect(listCloudFolderBooks(provider, 'Books', false, signal)).rejects.toMatchObject({
      name: 'AbortError',
    });
  });

  it('isolates errors, reports interactive books, and stops at quota', async () => {
    const books = ['done', 'cached', 'network', 'password', 'quota', 'pending'].map((name) =>
      makeEntry(name)
    );
    const cache = vi.fn(async ({ name }: CloudFileEntry) => {
      if (name === 'network') throw new Error('Connection failed');
      if (name === 'password') throw new Error('ManualBookOpenRequired');
      if (name === 'quota') throw new DOMException('No space', 'QuotaExceededError');
      return name === 'cached' ? ('cached' as const) : ('downloaded' as const);
    });
    const result = await downloadCloudFolderBooks(
      books,
      cache,
      vi.fn(),
      new AbortController().signal
    );
    expect(result).toEqual({
      downloaded: 1,
      cached: 1,
      failed: [books[2]],
      manual: [books[3]],
      stopped: 'quota',
      remaining: books.slice(4),
    });
    expect(cache).toHaveBeenCalledTimes(5);
  });

  it('preserves completed books when cancelled during the next item', async () => {
    const books = ['first', 'second', 'third'].map((name) => makeEntry(name));
    const controller = new AbortController();
    const cache = vi.fn(async ({ name }: CloudFileEntry) => {
      if (name === 'second') controller.abort();
      controller.signal.throwIfAborted();
      return 'downloaded' as const;
    });
    const result = await downloadCloudFolderBooks(books, cache, vi.fn(), controller.signal);
    expect(result.downloaded).toBe(1);
    expect(result.stopped).toBe('cancelled');
    expect(result.remaining).toEqual(books.slice(1));
    expect(cache).toHaveBeenCalledTimes(2);
  });
});
