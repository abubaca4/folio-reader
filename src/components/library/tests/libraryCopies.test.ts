import { h, render } from 'preact';
import { describe, expect, it, vi } from 'vitest';
import {
  getBookMetadata,
  getBookState,
  getConnectionStore,
  getPersistedProgressIndex,
  putBookMetadata,
  putBookState,
  putChaptersBatch,
  putPersistedProgressIndex,
} from '@/storage';
import type { BookSourceProvider } from '@/storage/providers';
import { type ProgressIndexEntry } from '@/sync';
import { LibraryView } from '@/components/LibraryView';
import { useLibraryHost, makeBook, confirmAction, openRemoveHistory } from './libraryHarness';

describe('Library book copies', () => {
  let host: HTMLDivElement;
  useLibraryHost((mountedHost) => {
    host = mountedHost;
  });

  async function renderMergedWebDavCopies() {
    render(h(LibraryView, {}), host);
    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="book-row-dup-host"]')).not.toBeNull();
    });
    expect(host.querySelector('[data-testid="book-row-dup-legacy"]')).toBeNull();
    expect(host.querySelectorAll('[data-testid^="book-row-"]')).toHaveLength(1);
  }

  it.each([
    { savedLabel: 'old-account', sourceId: 'webdav:default', configuredUsers: ['new-account'] },
    {
      savedLabel: 'old-account~old-server.example',
      sourceId: 'webdav:default',
      configuredUsers: ['old-account'],
    },
    { savedLabel: 'old-account', sourceId: 'webdav:default', configuredUsers: ['OLD-ACCOUNT'] },
    { savedLabel: undefined, sourceId: 'webdav:default', configuredUsers: ['old-account'] },
    {
      savedLabel: 'old-account',
      sourceId: undefined,
      configuredUsers: ['old-account', 'old-account'],
    },
  ])(
    'asks before opening an uncached book on an uncertain WebDAV account (%o)',
    async ({ savedLabel, sourceId, configuredUsers }) => {
      const store = getConnectionStore();
      const probes = configuredUsers.map((username, index) => {
        const connection = store.upsertWebDavConnection({
          sourceId: index === 0 ? 'webdav:default' : 'webdav:other',
          baseUrl: `https://nas-${index}.example/dav`,
          displayName: 'Books (old-account)',
          auth: { type: 'basic', username, password: 'test' },
        });
        return vi
          .spyOn(store.getBookSourceProvider(connection.sourceId)!, 'getFileMeta')
          .mockResolvedValue(null);
      });
      const authority = savedLabel ? `${savedLabel}@webdav` : 'webdav';
      await putPersistedProgressIndex([
        {
          bookId: 'dav-book',
          contentHash: 'dav-book-hash',
          fileName: 'Dune.fb2',
          pathSuffix: 'Books/Dune.fb2',
          sourceUri: `${authority}:/Books/Dune.fb2`,
          sourceId,
          p: 35,
          t: 2000,
        },
      ]);
      render(h(LibraryView, {}), host);
      const row = () => host.querySelector<HTMLElement>('[data-testid="book-row-cloud:dav-book"]');
      await vi.waitFor(() => expect(row()).not.toBeNull());
      row()!.click();
      await vi.waitFor(() =>
        expect(host.querySelector('[data-testid="uncached-book-prompt-modal"]')).not.toBeNull()
      );
      for (const probe of probes) expect(probe).not.toHaveBeenCalled();
    }
  );

  it.each(['dropbox', 'onedrive'] as const)(
    'does not use a reused %s slot or display name to open history',
    async (providerType) => {
      const store = getConnectionStore();
      const sourceId = providerType + ':default';
      const probe = vi.fn();
      const other: BookSourceProvider = {
        sourceId,
        providerType,
        displayName: 'old-user',
        getAccountLabel: () => 'new-user',
        isAuthenticated: async () => true,
        authenticate: vi.fn(),
        logout: vi.fn(),
        listDirectory: vi.fn(),
        getFileMeta: probe,
        downloadFileStream: vi.fn(),
      };
      vi.spyOn(store, 'getBookSourceProviders').mockReturnValue([other]);
      await putPersistedProgressIndex([
        {
          bookId: 'previous',
          contentHash: 'previous-hash',
          fileName: 'Story.fb2',
          pathSuffix: 'Story.fb2',
          sourceId,
          sourceUri: `old-user@${providerType}:/Story.fb2`,
          p: 12,
          t: 5000,
        },
      ]);
      render(h(LibraryView, {}), host);
      const row = () => host.querySelector<HTMLElement>('[data-testid="book-row-cloud:previous"]');
      await vi.waitFor(() => expect(row()).not.toBeNull());
      row()!.click();
      await vi.waitFor(() =>
        expect(host.querySelector('[data-testid="uncached-book-prompt-modal"]')).not.toBeNull()
      );
      expect(probe).not.toHaveBeenCalled();
    }
  );

  it('opens a cached WebDAV book locally after the saved connection changes user', async () => {
    const store = getConnectionStore();
    const sourceId = 'webdav:default';
    store.upsertWebDavConnection({
      sourceId,
      baseUrl: 'https://nas.example/dav',
      auth: { type: 'basic', username: 'new-account', password: 'test' },
    });
    const probe = vi
      .spyOn(store.getBookSourceProvider(sourceId)!, 'getFileMeta')
      .mockResolvedValue(null);
    await putBookMetadata(
      makeBook({
        pathHash: 'cached-dav',
        sourceId,
        sourceUri: 'old-account@webdav:/Dune.fb2',
        relativePath: 'cloud/webdav:default/Dune.fb2',
        opfsKey: 'books/Dune.fb2',
      })
    );
    render(h(LibraryView, {}), host);
    const row = () => host.querySelector<HTMLElement>('[data-testid="book-row-cached-dav"]');
    await vi.waitFor(() => expect(row()).not.toBeNull());
    row()!.click();
    await vi.waitFor(() => expect(window.location.hash).toBe('#/reader/cached-dav'));
    expect(probe).not.toHaveBeenCalled();
  });

  it.each(['cache', 'history'])(
    'merges duplicate rows and handles unpin and removal from %s across copies',
    async (action) => {
      const contentHash = 'a'.repeat(64);
      await putBookMetadata(
        makeBook({
          pathHash: 'same-webdav',
          relativePath: 'Books/Same.epub',
          fileName: 'Same.epub',
          format: 'epub',
          title: 'Same Book',
          contentHash,
          sourceId: 'webdav:nas',
          sourceUri: 'user@webdav:/Books/Same.epub',
          isPinned: true,
          lastOpenedAt: 8000,
        })
      );
      await putBookState({ pathHash: 'same-webdav', updatedAt: 8000, percent: 50 });
      await putBookMetadata(
        makeBook({
          pathHash: 'same-onedrive',
          relativePath: 'Books/Same.epub',
          fileName: 'Same.epub',
          format: 'epub',
          title: 'Same Book',
          contentHash,
          sourceId: 'onedrive:personal',
          sourceUri: 'acct@onedrive:/Books/Same.epub',
          lastOpenedAt: 9000,
        })
      );
      await putBookState({ pathHash: 'same-onedrive', updatedAt: 9000, percent: 90.1 });

      render(h(LibraryView, {}), host);
      await vi.waitFor(() => {
        expect(host.querySelector('[data-testid="book-row-same-onedrive"]')).not.toBeNull();
      });
      expect(host.querySelector('[data-testid="book-row-same-webdav"]')).toBeNull();
      expect(host.querySelectorAll('[data-testid^="book-row-"]')).toHaveLength(1);
      expect(host.textContent).toContain('90.1%');
      host.querySelector<HTMLButtonElement>('[data-testid="context-btn-same-onedrive"]')!.click();
      const pin = await vi.waitFor(() => {
        const button = host.querySelector<HTMLButtonElement>('[data-testid="ctx-toggle-pin"]');
        expect(button?.textContent).toContain('Unpin');
        return button!;
      });
      pin.click();
      await vi.waitFor(() => expect(host.querySelector('.badge-pinned')).toBeNull());
      expect((await getBookMetadata('same-webdav'))?.isPinned).toBe(false);
      expect((await getBookMetadata('same-onedrive'))?.isPinned).toBe(false);
      host.querySelector<HTMLButtonElement>('[data-testid="context-btn-same-onedrive"]')!.click();
      const remove = await vi.waitFor(() => {
        const button = host.querySelector<HTMLButtonElement>(
          `[data-testid="ctx-remove-${action}"]`
        );
        expect(button).not.toBeNull();
        return button!;
      });
      remove.click();
      await confirmAction(host);
      await vi.waitFor(async () => {
        for (const key of ['same-onedrive', 'same-webdav']) {
          expect(await getBookMetadata(key)).toBeUndefined();
          expect(Boolean(await getBookState(key))).toBe(action === 'cache');
        }
      });
    }
  );

  it('merges different editions of one canonical cloud path across legacy and host-qualified WebDAV labels', async () => {
    await putBookMetadata(
      makeBook({
        pathHash: 'dup-legacy',
        relativePath: 'cloud/webdav:nas/Books/Same.zip::member.fb2',
        fileName: 'member.fb2',
        archiveInnerPath: 'member.fb2',
        title: 'Same Book',
        contentHash: 'a'.repeat(64),
        syncBookId: 'bk-legacy',
        sourceId: 'webdav:nas',
        sourceUri: 'user@webdav:/Books/Same.zip::member.fb2',
        isPinned: true,
        lastOpenedAt: 8000,
      })
    );
    await putBookState({ pathHash: 'dup-legacy', updatedAt: 8000, percent: 50 });
    await putBookMetadata(
      makeBook({
        pathHash: 'dup-host',
        relativePath: 'cloud/webdav:nas@user~nas.example/Books/Same.zip::member.fb2',
        fileName: 'member.fb2',
        archiveInnerPath: 'member.fb2',
        title: 'Same Book',
        contentHash: 'b'.repeat(64),
        syncBookId: 'bk-host',
        sourceId: 'webdav:nas',
        sourceUri: 'user~nas.example@webdav:/Books/Same.zip::member.fb2',
        lastOpenedAt: 9000,
      })
    );
    await putBookState({ pathHash: 'dup-host', updatedAt: 9000, percent: 90.1 });

    await renderMergedWebDavCopies();
    expect(host.textContent).toContain('90.1%');
    // Pinned flag is kept from any copy in the group.
    expect(host.querySelector('[data-testid="book-row-dup-host"] .badge-pinned')?.textContent).toBe(
      'Pinned'
    );
  });

  it('keeps different WebDAV hosts separate even with an ambiguous legacy login', async () => {
    const copies = [
      { id: 'legacy', label: 'user', hash: 'a' },
      { id: 'first-host', label: 'user~first.example', hash: 'b' },
      { id: 'second-host', label: 'user~second.example', hash: 'c' },
    ];
    for (const { id, label, hash } of copies) {
      await putBookMetadata(
        makeBook({
          pathHash: id,
          relativePath: 'cloud/webdav:nas/Books/Same.fb2',
          fileName: 'Same.fb2',
          contentHash: hash.repeat(64),
          syncBookId: id,
          sourceId: 'webdav:nas',
          sourceUri: `${label}@webdav:/Books/Same.fb2`,
        })
      );
    }
    await putPersistedProgressIndex(
      copies.map(({ id, label, hash }) => ({
        bookId: id,
        contentHash: hash.repeat(64),
        fileName: 'Same.fb2',
        pathSuffix: 'Books/Same.fb2',
        sourceUri: `${label}@webdav:/Books/Same.fb2`,
        p: 0,
        t: 1,
      }))
    );

    render(h(LibraryView, {}), host);
    await vi.waitFor(() =>
      expect(host.querySelectorAll('[data-testid^="book-row-"]')).toHaveLength(3)
    );
    await openRemoveHistory(host, 'first-host');
    await confirmAction(host);
    await vi.waitFor(async () => {
      expect(await getBookMetadata('first-host')).toBeUndefined();
      expect(await getBookMetadata('legacy')).toBeDefined();
      expect(await getBookMetadata('second-host')).toBeDefined();
      expect((await getPersistedProgressIndex()).map((entry) => entry.bookId)).toEqual([
        'legacy',
        'second-host',
      ]);
    });
  });

  it('keeps different ZIP members separate even when older metadata shares the container hash and ID', async () => {
    const sourceUri = 'user~nas.example@webdav:/Books/Collection.zip';
    const sharedHash = 'a'.repeat(64);
    for (const id of ['first', 'second']) {
      await putBookMetadata(
        makeBook({
          pathHash: id,
          relativePath: `cloud/webdav:nas/Books/Collection.zip::${id}.fb2`,
          archiveInnerPath: `${id}.fb2`,
          fileName: `${id}.fb2`,
          contentHash: sharedHash,
          syncBookId: 'shared',
          sourceId: 'webdav:nas',
          sourceUri,
        })
      );
    }
    await putPersistedProgressIndex([
      {
        bookId: 'shared',
        contentHash: sharedHash,
        fileName: 'second.fb2',
        pathSuffix: 'Books/Collection.zip::second.fb2',
        sourceUri,
        p: 0,
        t: 1,
      },
    ]);

    render(h(LibraryView, {}), host);
    await vi.waitFor(() =>
      expect(host.querySelectorAll('[data-testid^="book-row-"]')).toHaveLength(2)
    );
    await openRemoveHistory(host, 'first');
    await confirmAction(host);
    await vi.waitFor(async () => {
      expect(await getBookMetadata('first')).toBeUndefined();
      expect(await getBookMetadata('second')).toBeDefined();
      expect((await getPersistedProgressIndex()).map((entry) => entry.bookId)).toEqual(['shared']);
      expect(host.querySelectorAll('[data-testid^="book-row-"]')).toHaveLength(1);
    });
  });

  it.each([false, true])(
    'shows the latest edition size despite a newer read of the old copy (both in index: %s)',
    async (bothInIndex) => {
      await putBookMetadata(
        makeBook({
          pathHash: 'dup-legacy',
          relativePath: 'cloud/webdav:nas/Books/Same.zip::member.fb2',
          fileName: 'member.fb2',
          archiveInnerPath: 'member.fb2',
          title: 'Same Book',
          fileSize: 213700,
          contentHash: 'a'.repeat(64),
          syncBookId: 'bk-legacy',
          sourceId: 'webdav:nas',
          sourceUri: 'user@webdav:/Books/Same.zip::member.fb2',
          lastOpenedAt: 9500,
          totalChars: 1000,
        })
      );
      await putBookState({
        pathHash: 'dup-legacy',
        updatedAt: 9500,
        percent: 99.8,
        anchor: {
          chapterId: 'old-chapter',
          chapterIndex: 0,
          blockIndex: 0,
          charOffset: 12,
          contextBefore: 'The book has ',
          contextAfter: 'a recognizable passage.',
          updatedAt: 9500,
          globalPercent: 99.8,
        },
      });
      await putBookMetadata(
        makeBook({
          pathHash: 'dup-host',
          relativePath: 'cloud/webdav:nas@user~nas.example/Books/Same.zip::member.fb2',
          fileName: 'member.fb2',
          archiveInnerPath: 'member.fb2',
          title: 'Same Book',
          fileSize: 226300,
          contentHash: 'b'.repeat(64),
          syncBookId: 'bk-host',
          sourceId: 'webdav:nas',
          sourceUri: 'user~nas.example@webdav:/Books/Same.zip::member.fb2',
          lastOpenedAt: 8000,
          totalChars: 2000,
          chapterIds: ['renamed-chapter'],
        })
      );
      await putChaptersBatch([
        {
          pathHash: 'dup-host',
          chapterIndex: 0,
          chapterId: 'renamed-chapter',
          title: 'Renamed chapter',
          html: '<p data-block="0">The book has a recognizable passage.</p>',
          charCount: 36,
          cumulativeCharOffset: 0,
          blockCount: 1,
        },
      ]);
      await putBookState({ pathHash: 'dup-host', updatedAt: 8000, percent: 99.8 });
      const entries: ProgressIndexEntry[] = [
        {
          bookId: 'bk-host',
          contentHash: 'b'.repeat(64),
          fileName: 'member.fb2',
          pathSuffix: 'Books/Same.zip::member.fb2',
          archiveInnerPath: 'member.fb2',
          sourceUri: 'user~nas.example@webdav:/Books/Same.zip::member.fb2',
          title: 'Same Book',
          author: 'Frank Herbert',
          fileSize: 226300,
          p: 99.8,
          t: 9000,
        },
      ];
      if (bothInIndex)
        entries.push({
          ...entries[0]!,
          bookId: 'bk-legacy',
          contentHash: 'a'.repeat(64),
          sourceUri: 'user@webdav:/Books/Same.zip::member.fb2',
          fileSize: 213700,
          t: 7500,
        });
      await putPersistedProgressIndex(entries);

      await renderMergedWebDavCopies();
      expect(host.textContent).toContain('221.0 KB');
      expect(host.textContent).not.toContain('208.7 KB');
    }
  );
});
