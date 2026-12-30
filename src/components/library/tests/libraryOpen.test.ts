import { h, render } from 'preact';
import { act } from 'preact/test-utils';
import * as cloudLoader from '@/sync/cloudBookLoader';
import * as parserClient from '@/parsers/import/client';
import type { IngestResult } from '@/parsers';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getPlatform, setPlatformFileStore } from '@/platform';
import { createMemoryFileStore } from '@/platform/tests/memoryFileStore';
import { createMemoryKV } from '@/storage/tests/memoryKeyValue';
import {
  ConnectionStore,
  getConnectionStore,
  putBookMetadata,
  putPersistedProgressIndex,
  setConnectionStoreForTests,
} from '@/storage';
import type { BookSourceProvider, CloudFileEntry } from '@/storage/providers';
import { useLibraryOpenIntent } from '../opening/useLibraryOpenIntent';
import { useOpenHistoryBook } from '../opening/useOpenHistoryBook';
import { LibraryView } from '@/components/LibraryView';
import { useLibraryHost, deferred, makeBook, confirmAction } from './libraryHarness';

describe('Library book opening', () => {
  let host: HTMLDivElement;
  useLibraryHost((mountedHost) => {
    host = mountedHost;
  });

  it('opens and removes exact copies from a shared offline folder', async () => {
    const originalStore = getPlatform().fileStore;
    const store = createMemoryFileStore();
    setPlatformFileStore(store);
    try {
      for (const hash of ['one', 'two']) {
        await store.writeBytes(hash, new Uint8Array([1]));
        await putBookMetadata(
          makeBook({
            pathHash: hash,
            opfsKey: hash,
            sourceId: 'webdav:' + hash,
            sourceUri: 'user~server.example@webdav:/Series/Dune.fb2',
            relativePath: 'cloud/webdav:' + hash + '/Series/Dune.fb2',
          })
        );
      }
      await putBookMetadata(
        makeBook({ pathHash: 'missing', opfsKey: 'missing', title: 'Missing' })
      );
      render(h(LibraryView, {}), host);
      const click = async (selector: string) => {
        const button = await vi.waitFor(() => {
          const element = host.querySelector<HTMLButtonElement>(selector);
          expect(element).not.toBeNull();
          return element!;
        });
        button.click();
      };
      await click('[data-testid="cached-view-toggle"]');
      expect(host.querySelector('[data-testid="cached-file-missing"]')).toBeNull();
      await click('[data-testid="cached-folder"]');
      await vi.waitFor(() => {
        expect(host.querySelector('[data-testid="cached-file-one"]')?.textContent).toContain(
          'WebDAV (1)'
        );
        expect(host.querySelector('[data-testid="cached-file-two"]')?.textContent).toContain(
          'WebDAV (2)'
        );
      });
      expect(host.textContent).not.toContain('server.example');
      expect(host.querySelector('[data-testid="cached-file-one"]')?.textContent).toContain(
        'Dune.fb2'
      );
      await click('[data-testid="cached-file-one"] .recent-book-open');
      expect(window.location.hash).toBe('#/reader/one');
      window.location.hash = '#/library/cache?path=Series';
      window.dispatchEvent(new HashChangeEvent('hashchange'));
      await click('[data-testid="cached-file-one"] [aria-haspopup="dialog"]');
      await click('[data-testid="ctx-remove-cache"]');
      await confirmAction(host);
      await vi.waitFor(() =>
        expect(host.querySelector('[data-testid="cached-file-one"]')).toBeNull()
      );
      expect(host.querySelector('[data-testid="cached-file-two"]')).not.toBeNull();
      expect(await store.exists('one')).toBe(false);
      expect(await store.exists('two')).toBe(true);
    } finally {
      setPlatformFileStore(originalStore);
    }
  });

  describe('library open intent', () => {
    const sourceId = 'webdav:race';
    const remoteEntry = (name: string): CloudFileEntry => ({
      id: name,
      name,
      relativePath: name,
      isFolder: false,
      size: 100,
      mtime: 500,
      eTag: 'new',
    });
    const row = (key: string) => host.querySelector<HTMLElement>(`[data-testid="book-row-${key}"]`);
    const busy = () => host.querySelector('[data-testid="parse-progress"]')?.textContent;
    const result = (pathHash: string): cloudLoader.OpenCloudBookResult => ({
      kind: 'book',
      metadata: makeBook({ pathHash }),
      fromCache: false,
    });

    async function setup() {
      const store = getConnectionStore();
      store.upsertWebDavConnection({
        sourceId,
        displayName: 'Race',
        baseUrl: 'https://nas.example/dav',
        booksRootPath: '',
      });
      const meta = vi.fn(async (path: string): Promise<CloudFileEntry | null> => remoteEntry(path));
      const provider: BookSourceProvider = {
        sourceId,
        providerType: 'webdav',
        displayName: 'Race',
        isAuthenticated: async () => true,
        authenticate: async () => {},
        logout: async () => {},
        getFileMeta: meta,
        listDirectory: async () => [],
        downloadFileStream: vi.fn(),
        getAccountLabel: () => 'nas.example',
      };
      vi.spyOn(store, 'getBookSourceProvider').mockReturnValue(provider);
      vi.spyOn(store, 'getBookSourceProviders').mockReturnValue([provider]);
      await putBookMetadata(
        makeBook({
          pathHash: 'A',
          relativePath: 'A.fb2',
          fileName: 'A.fb2',
          sourceId,
          sourceUri: 'nas.example@webdav:/A.fb2',
          opfsKey: 'books/A',
          remoteEtag: 'old',
        })
      );
      await putPersistedProgressIndex([
        {
          bookId: 'B',
          fileName: 'B.fb2',
          pathSuffix: 'B.fb2',
          contentHash: 'hash-B',
          sourceId,
          sourceUri: 'nas.example@webdav:/B.fb2',
          p: 5,
          t: 1,
        },
      ]);
      render(h(LibraryView, {}), host);
      await vi.waitFor(() => expect(row('cloud:B')).not.toBeNull());
      return meta;
    }

    afterEach(() => vi.restoreAllMocks());

    it('keeps the active open busy when an unavailable cache lookup is superseded', async () => {
      const notify = vi.fn();
      let open!: ReturnType<typeof useLibraryOpenIntent>;
      let history!: ReturnType<typeof useOpenHistoryBook>;
      function Probe() {
        open = useLibraryOpenIntent();
        history = useOpenHistoryBook(
          open,
          async () => {},
          async () => {},
          notify
        );
        return null;
      }
      render(h(Probe, {}), host);
      await act(async () => {
        const lookup = history.openUncachedHistoryItem(
          open.beginOpen(),
          {
            key: 'missing',
            title: 'Missing source',
            format: 'fb2',
            percent: 5,
            lastReadAt: 1,
            isCached: false,
            isPinned: false,
            sourceId: 'webdav:disconnected',
            relativePath: 'Missing.fb2',
            fileName: 'Missing.fb2',
          },
          false,
          true
        );
        // Run between the provider lookup finishing and its caller handling the fallback.
        await Promise.resolve();
        open.beginOpen();
        open.setBusyLabel('Opening the next book');
        await lookup;
      });
      expect(open.busyLabel).toBe('Opening the next book');
      expect(notify).not.toHaveBeenCalled();
    });

    it('does not navigate on a stale cached probe, or start a stale uncached download', async () => {
      const meta = await setup();
      const a = deferred<CloudFileEntry | null>();
      const b = deferred<CloudFileEntry | null>();
      meta.mockReturnValueOnce(a.promise).mockReturnValueOnce(b.promise);
      const load = vi.spyOn(cloudLoader, 'openOrCacheCloudBook');
      row('A')!.click();
      await vi.waitFor(() => expect(meta).toHaveBeenCalledWith('A.fb2'));
      row('cloud:B')!.click();
      await vi.waitFor(() => expect(meta).toHaveBeenCalledWith('B.fb2'));
      await act(async () => {
        a.resolve(null);
      });
      expect(window.location.hash).toBe('#/library');
      // A new device picker supersedes B even if the user picks no file.
      host.querySelector<HTMLButtonElement>('[data-testid="quick-source-local"]')!.click();
      await act(async () => {
        b.resolve(remoteEntry('B.fb2'));
      });
      expect(load).not.toHaveBeenCalled();
      expect(window.location.hash).toBe('#/library');
    });

    it('keeps B busy and opens only B when a superseded download completes', async () => {
      await setup();
      const a = deferred<cloudLoader.OpenCloudBookResult>();
      const b = deferred<cloudLoader.OpenCloudBookResult>();
      const load = vi
        .spyOn(cloudLoader, 'openOrCacheCloudBook')
        .mockReturnValueOnce(a.promise)
        .mockReturnValueOnce(b.promise);
      row('A')!.click();
      await vi.waitFor(() => expect(busy()).toContain('A.fb2'));
      row('cloud:B')!.click();
      await vi.waitFor(() => expect(busy()).toContain('B.fb2'));
      const first = load.mock.calls[0]![0];
      expect(first.signal?.aborted).toBe(true);
      await act(async () => {
        first.onProgress?.({ stage: 'reading', percent: 99 });
        a.resolve(result('A'));
      });
      expect(busy()).toContain('B.fb2');
      expect(window.location.hash).toBe('#/library');
      b.resolve(result('B'));
      await vi.waitFor(() => expect(window.location.hash).toBe('#/reader/B'));
    });

    it('does not open an archive entry after a device import supersedes it and is cancelled', async () => {
      await setup();
      const archive = deferred<IngestResult>();
      const device = deferred<IngestResult>();
      const read = vi
        .spyOn(parserClient, 'importBookStream')
        .mockResolvedValueOnce({
          kind: 'archive-directory',
          opfsKey: 'books/archive',
          archivePath: 'local/archive.zip',
          archiveName: 'archive.zip',
          entries: ['A', 'B'].map((name, entryIndex) => ({
            entryIndex,
            decodedPath: name,
            fileName: name,
            format: 'fb2',
            uncompressedSize: 1,
            compressedSize: 1,
          })),
        })
        .mockReturnValueOnce(device.promise);
      vi.spyOn(parserClient, 'importArchiveEntryFromOpfs').mockReturnValue(archive.promise);
      const pick = (name: string) => {
        host.querySelector<HTMLButtonElement>('[data-testid="quick-source-local"]')!.click();
        const input = host.querySelector<HTMLInputElement>('[data-testid="file-input"]')!;
        Object.defineProperty(input, 'files', {
          configurable: true,
          value: [new File(['test'], name)],
        });
        input.dispatchEvent(new Event('change', { bubbles: true }));
      };
      pick('archive.zip');
      await vi.waitFor(() =>
        expect(host.querySelector('[data-testid="archive-picker"] li')).not.toBeNull()
      );
      host.querySelector<HTMLElement>('[data-testid="archive-picker"] li')!.click();
      pick('device.fb2');
      await act(async () => {
        archive.resolve({ kind: 'book', metadata: makeBook() });
      });
      expect(busy()).toContain('device.fb2');
      host.querySelector<HTMLButtonElement>('[data-testid="cloud-download-cancel-btn"]')!.click();
      await act(async () => {
        read.mock.calls[1]![0].onProgress?.({ stage: 'reading', percent: 99 });
        device.resolve({ kind: 'book', metadata: makeBook() });
      });
      expect(busy()).toBeUndefined();
      expect(window.location.hash).toBe('#/library');
    });

    it('uses the saved ZIP encoding at import time and keeps it for the archive member', async () => {
      const key = 'folio-reader-zip-codepage-v1';
      const previous = localStorage.getItem(key);
      localStorage.setItem(key, 'auto');
      try {
        await setup();
        const read = vi.spyOn(parserClient, 'importBookStream').mockResolvedValue({
          kind: 'archive-directory',
          opfsKey: 'books/archive',
          archivePath: 'local/archive.zip',
          archiveName: 'archive.zip',
          entries: [
            {
              entryIndex: 0,
              decodedPath: 'Книга.fb2',
              fileName: 'Книга.fb2',
              format: 'fb2',
              uncompressedSize: 1,
              compressedSize: 1,
            },
          ],
        });
        const member = vi.spyOn(parserClient, 'importArchiveEntryFromOpfs').mockResolvedValue({
          kind: 'book',
          metadata: makeBook({ pathHash: 'member' }),
        });
        localStorage.setItem(key, 'cp866');
        host.querySelector<HTMLButtonElement>('[data-testid="quick-source-local"]')!.click();
        const input = host.querySelector<HTMLInputElement>('[data-testid="file-input"]')!;
        Object.defineProperty(input, 'files', {
          configurable: true,
          value: [new File(['test'], 'archive.zip')],
        });
        input.dispatchEvent(new Event('change', { bubbles: true }));
        const entry = await vi.waitFor(() => {
          const item = host.querySelector<HTMLElement>('[data-testid="archive-picker"] li');
          expect(item).not.toBeNull();
          return item!;
        });
        expect(read).toHaveBeenCalledWith(expect.objectContaining({ zipCodepage: 'cp866' }));
        localStorage.setItem(key, 'utf-8');
        entry.click();
        expect(member).toHaveBeenCalledWith(expect.objectContaining({ zipCodepage: 'cp866' }));
        await vi.waitFor(() =>
          expect(host.querySelector('[data-testid="archive-picker"]')).toBeNull()
        );
      } finally {
        if (previous === null) localStorage.removeItem(key);
        else localStorage.setItem(key, previous);
      }
    });

    it.each(['route-away', 'unmount', 'cancel'])(
      'ignores a late download after %s',
      async (action) => {
        await setup();
        const gate = deferred<cloudLoader.OpenCloudBookResult>();
        const load = vi.spyOn(cloudLoader, 'openOrCacheCloudBook').mockReturnValue(gate.promise);
        row('cloud:B')!.click();
        await vi.waitFor(() => expect(busy()).toContain('B.fb2'));
        if (action === 'route-away') window.location.hash = '#/settings';
        else if (action === 'unmount') render(null, host);
        else
          host
            .querySelector<HTMLButtonElement>('[data-testid="cloud-download-cancel-btn"]')!
            .click();
        await act(async () => {
          gate.resolve(result('B'));
        });
        expect(window.location.hash).toBe(action === 'route-away' ? '#/settings' : '#/library');
        await vi.waitFor(() => expect(load.mock.calls[0]![0].signal?.aborted).toBe(true));
        expect(busy()).toBeUndefined();
      }
    );

    it('shows the localized parse error instead of opening the cached book on a corrupt replacement', async () => {
      await setup();
      vi.spyOn(cloudLoader, 'openOrCacheCloudBook').mockRejectedValue(new Error('Invalid EPUB'));
      vi.spyOn(console, 'error').mockImplementation(() => {});
      row('A')!.click();
      await vi.waitFor(() =>
        expect(host.querySelector('[role="alert"]')?.textContent).toBe(
          'Failed to open book: Invalid EPUB'
        )
      );
      expect(window.location.hash).toBe('#/library');
    });
  });

  it('opens "Book not cached" (Open from device / Open from cloud) dialog for uncached unlinked book when cloud sources are connected and opens CloudBrowserView with lookup hint', async () => {
    const fileStore = createMemoryFileStore();
    setPlatformFileStore(fileStore);

    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      if (url.startsWith('https://nas.example.com/dav') && method === 'PROPFIND') {
        return new Response(
          `<?xml version="1.0" encoding="utf-8"?>
<d:multistatus xmlns:d="DAV:">
  <d:response>
    <d:href>/dav/</d:href>
    <d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat>
  </d:response>
  <d:response>
    <d:href>/dav/Dune.fb2</d:href>
    <d:propstat><d:prop><d:getcontentlength>128</d:getcontentlength><d:resourcetype/></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat>
  </d:response>
</d:multistatus>`,
          { status: 207, headers: { 'Content-Type': 'application/xml' } }
        );
      }
      return new Response('', { status: 404 });
    });

    const store = new ConnectionStore({
      storage: createMemoryKV(),
      sessionStorage: createMemoryKV(),
      providerFactoryOptions: {
        fetchFn: fetchMock,
        tokenStorage: createMemoryKV(),
        pkceStorage: createMemoryKV(),
      },
    });
    store.upsertWebDavConnection({
      sourceId: 'webdav:nas',
      displayName: 'Home NAS',
      baseUrl: 'https://nas.example.com/dav',
      booksRootPath: '',
      auth: { type: 'none' },
    });
    setConnectionStoreForTests(store);

    // Uncached local/AlReader entry AND uncached entry from a removed Dropbox account
    await putPersistedProgressIndex([
      {
        bookId: 'bk_unlinked_local',
        contentHash: 'hash-unlinked-local',
        pathSuffix: 'local/dune.fb2',
        fileName: 'Dune.fb2',
        sourceUri: 'local:/local/Dune.fb2',
        format: 'fb2',
        title: 'Dune (AlReader)',
        p: 42.5,
        t: 10_000,
      },
      {
        bookId: 'bk_removed_cloud',
        contentHash: 'hash-removed-cloud',
        pathSuffix: 'books/hyperion.epub',
        fileName: 'Hyperion.epub',
        sourceId: 'dropbox:removed_account',
        sourceUri: 'removed@dropbox:/books/Hyperion.epub',
        format: 'epub',
        title: 'Hyperion',
        p: 31,
        t: 9_000,
      },
    ]);

    render(h(LibraryView, {}), host);
    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="book-row-cloud:bk_removed_cloud"]')).not.toBeNull();
    });

    // Clicking uncached entry from removed account ALSO shows Open from device / Open from cloud dialog
    (host.querySelector('[data-testid="book-row-cloud:bk_removed_cloud"]') as HTMLElement).click();
    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="uncached-book-prompt-modal"]')).not.toBeNull();
    });
    const removedModal = host.querySelector('[data-testid="uncached-book-prompt-modal"]');
    expect(removedModal?.textContent).toContain('Hyperion');
    expect(host.querySelector('[data-testid="uncached-open-device-btn"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="uncached-open-cloud-btn"]')).not.toBeNull();

    // Dismiss and click local/AlReader uncached item
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="uncached-book-prompt-modal"]')).toBeNull();
    });

    (host.querySelector('[data-testid="book-row-cloud:bk_unlinked_local"]') as HTMLElement).click();
    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="uncached-book-prompt-modal"]')).not.toBeNull();
    });
    const promptModal = host.querySelector('[data-testid="uncached-book-prompt-modal"]');
    expect(promptModal?.textContent).toContain('Dune (AlReader)');

    // Clicking "Open from cloud" opens CloudBrowserView with subtle "Looking for:" hint banner
    (host.querySelector('[data-testid="uncached-open-cloud-btn"]') as HTMLButtonElement).click();
    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="cloud-browser-view"]')).not.toBeNull();
      expect(host.querySelector('[data-testid="cloud-lookup-hint"]')?.textContent).toContain(
        'Dune (AlReader)'
      );
    });
  });
});
