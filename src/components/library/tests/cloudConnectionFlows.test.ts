import { gzipSync } from 'node:zlib';
import { h, render } from 'preact';
import { describe, expect, it, vi } from 'vitest';
import { setPlatformFileStore } from '@/platform';
import { createMemoryFileStore } from '@/platform/tests/memoryFileStore';
import { nodeCompute } from '@/platform/tests/nodePlatform';
import { createMemoryKV } from '@/storage/tests/memoryKeyValue';
import {
  ConnectionStore,
  getPersistedProgressIndex,
  putPersistedProgressIndex,
  setConnectionStoreForTests,
} from '@/storage';
import type { BookSourceProvider } from '@/storage/providers';
import {
  configureCloudSyncEngine,
  type ProgressIndexEntry,
  saveLocalMetadataCatalog,
} from '@/sync';
import { openAddConnection } from '@/components/library/tests/connectionForm';
import { CloudBrowserView } from '@/components/library/CloudBrowserView';
import { CloudConnectionsModal } from '@/components/library/CloudConnectionsModal';
import { useLibraryHost, confirmAction, mockOfflineWebDav } from './libraryHarness';

describe('Cloud connection workflows', () => {
  let host: HTMLDivElement;
  useLibraryHost((mountedHost) => {
    host = mountedHost;
  });

  function setupSyncSwitch() {
    const fileStore = createMemoryFileStore();
    setPlatformFileStore(fileStore);

    const dropboxRemoteFiles = new Map<string, Uint8Array>();
    const webdavRemoteFiles = new Map<string, Uint8Array>();
    const webdavVersions = new Map<string, number>();
    const webdavETag = (url: string) => `"rev-${webdavVersions.get(url) ?? 0}"`;
    let webdavProbeStatus = 200;

    const remotePopulatedEntries: ProgressIndexEntry[] = [
      {
        bookId: 'bk_from_nas',
        contentHash: 'hash-from-nas',
        pathSuffix: 'books/anathem.epub',
        fileName: 'anathem.epub',
        sourceUri: 'nas@webdav:/books/anathem.epub',
        title: 'Anathem',
        p: 61,
        t: 11_000,
      },
    ];

    function respondWebDav(url: string, method: string, init?: RequestInit): Response | undefined {
      if (method === 'GET') {
        if (webdavProbeStatus >= 400) {
          return new Response('Auth expired', { status: webdavProbeStatus });
        }
        const bytes = webdavRemoteFiles.get(url);
        return bytes
          ? new Response(new Uint8Array(bytes), { headers: { ETag: webdavETag(url) } })
          : new Response('Not found', { status: 404 });
      }
      if (method === 'MKCOL') {
        return new Response('', { status: 201 });
      }
      if (method === 'PUT') {
        const headers = new Headers(init?.headers);
        const exists = webdavRemoteFiles.has(url);
        const match = headers.get('If-Match');
        if (
          (match !== null && (!exists || match !== webdavETag(url))) ||
          (headers.get('If-None-Match') === '*' && exists)
        ) {
          return new Response(null, { status: 412 });
        }
        webdavRemoteFiles.set(url, new Uint8Array(init?.body as Uint8Array));
        webdavVersions.set(url, (webdavVersions.get(url) ?? 0) + 1);
        return new Response(null, { status: 204 });
      }
    }

    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      if (url === 'https://content.dropboxapi.com/2/files/download') {
        const arg = JSON.parse(new Headers(init?.headers).get('Dropbox-API-Arg') ?? '{}') as {
          path: string;
        };
        const bytes = dropboxRemoteFiles.get(arg.path);
        return bytes
          ? new Response(new Uint8Array(bytes), { status: 200 })
          : new Response(JSON.stringify({ error_summary: 'path/not_found/.' }), { status: 409 });
      }
      if (url === 'https://content.dropboxapi.com/2/files/upload') {
        const arg = JSON.parse(new Headers(init?.headers).get('Dropbox-API-Arg') ?? '{}') as {
          path: string;
        };
        dropboxRemoteFiles.set(arg.path, new Uint8Array(init?.body as Uint8Array));
        return new Response(JSON.stringify({ name: arg.path }), { status: 200 });
      }
      if (url.startsWith('https://nas.example.com/dav')) {
        return respondWebDav(url, method, init) ?? new Response('', { status: 200 });
      }
      return new Response('', { status: 200 });
    });

    const kvStorage = createMemoryKV({
      'folio-reader:dropbox:tokens:dropbox:default': JSON.stringify({
        accessToken: 'tok-dbx',
        expiresAt: Date.now() + 3_600_000,
      }),
    });
    const store = new ConnectionStore({
      storage: createMemoryKV(),
      sessionStorage: createMemoryKV(),
      providerFactoryOptions: {
        fetchFn: fetchMock,
        tokenStorage: kvStorage,
        pkceStorage: createMemoryKV(),
      },
    });
    store.upsertDropboxConnection({
      sourceId: 'dropbox:default',
      displayName: 'Personal Dropbox',
      appKey: 'app-key-1',
      booksSubfolder: '',
    });
    store.upsertWebDavConnection({
      sourceId: 'webdav:nas',
      displayName: 'Home NAS',
      baseUrl: 'https://nas.example.com/dav',
      booksRootPath: '',
      auth: { type: 'none' },
    });
    setConnectionStoreForTests(store);

    configureCloudSyncEngine({
      getSyncProvider: () => store.getActiveSyncProvider(),
      getActiveSyncSourceId: () => store.getActiveSyncSourceId(),
      fileStore,
      compute: nodeCompute,
      now: () => 50_000,
    });
    return {
      store,
      remotePopulatedEntries,
      webdavRemoteFiles,
      dropboxRemoteFiles,
      setProbeStatus: (status: number) => {
        webdavProbeStatus = status;
      },
    };
  }
  it('CloudConnectionsModal handles state-aware switch transitions (empty local auto-pull, 2-option empty remote, 3-option populated remote, probe failure abort, disable & remove)', async () => {
    const { store, remotePopulatedEntries, webdavRemoteFiles, dropboxRemoteFiles, setProbeStatus } =
      setupSyncSwitch();

    const toasted: string[] = [];
    render(
      h(CloudConnectionsModal, {
        open: true,
        onClose: () => {},
        onNotify: (m) => toasted.push(m),
      }),
      host
    );
    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="drawer-sync-backend-select"]')).not.toBeNull();
    });

    // Must NOT have a standalone Push history & settings button
    expect(host.querySelector('[data-testid="push-history-settings-btn"]')).toBeNull();
    const select = host.querySelector(
      '[data-testid="drawer-sync-backend-select"]'
    ) as HTMLSelectElement;

    // 1. Empty local -> populated WebDAV: skips dialog and pulls remote entries directly
    webdavRemoteFiles.set(
      'https://nas.example.com/dav/.cloudreader/progress-index.json.gz',
      new Uint8Array(gzipSync(new TextEncoder().encode(JSON.stringify(remotePopulatedEntries))))
    );
    select.value = 'webdav:nas';
    select.dispatchEvent(new Event('change', { bubbles: true }));
    await vi.waitFor(() => {
      expect(store.getActiveSyncSourceId()).toBe('webdav:nas');
    });
    expect(host.querySelector('[data-testid="sync-switch-dialog"]')).toBeNull();
    expect((await getPersistedProgressIndex()).map((e) => e.bookId)).toEqual(['bk_from_nas']);

    // 2. Non-empty local -> empty Dropbox: shows 2-option + Cancel dialog
    select.value = 'dropbox:default';
    select.dispatchEvent(new Event('change', { bubbles: true }));
    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="sync-switch-upload-local-btn"]')).not.toBeNull();
    });
    expect(host.querySelector('[data-testid="sync-switch-start-empty-btn"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="sync-switch-merge-btn"]')).toBeNull();

    // Cancel reverts dropdown cleanly
    (host.querySelector('[data-testid="sync-switch-cancel-btn"]') as HTMLButtonElement).click();
    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="sync-switch-dialog"]')).toBeNull();
      expect(select.value).toBe('webdav:nas');
    });
    expect(store.getActiveSyncSourceId()).toBe('webdav:nas');

    // Confirm "Upload local history & settings to cloud"
    select.value = 'dropbox:default';
    select.dispatchEvent(new Event('change', { bubbles: true }));
    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="sync-switch-upload-local-btn"]')).not.toBeNull();
    });
    (
      host.querySelector('[data-testid="sync-switch-upload-local-btn"]') as HTMLButtonElement
    ).click();
    await vi.waitFor(() => {
      expect(store.getActiveSyncSourceId()).toBe('dropbox:default');
    });
    expect(dropboxRemoteFiles.has('/.cloudreader/progress-index.json.gz')).toBe(true);

    // 3. Probe failure on WebDAV (401) aborts switch, keeps Dropbox active, shows CloudStorageError toast
    setProbeStatus(401);
    select.value = 'webdav:nas';
    select.dispatchEvent(new Event('change', { bubbles: true }));
    await vi.waitFor(() => {
      expect(toasted.some((m) => m.includes('session expired'))).toBe(true);
    });
    expect(store.getActiveSyncSourceId()).toBe('dropbox:default');
    expect(select.value).toBe('dropbox:default');
    expect(host.querySelector('[data-testid="sync-switch-dialog"]')).toBeNull();

    // 4. Non-empty local -> populated WebDAV: shows 3-option + Cancel dialog (Merge / Use local / Use cloud)
    setProbeStatus(200);
    await putPersistedProgressIndex([
      ...remotePopulatedEntries,
      {
        bookId: 'bk_local_extra',
        contentHash: 'hash-local-extra',
        pathSuffix: 'local/extra.fb2',
        fileName: 'extra.fb2',
        title: 'Local Extra',
        p: 25,
        t: 15_000,
      },
    ]);
    select.value = 'webdav:nas';
    select.dispatchEvent(new Event('change', { bubbles: true }));
    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="sync-switch-merge-btn"]')).not.toBeNull();
    });
    expect(host.querySelector('[data-testid="sync-switch-use-local-btn"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="sync-switch-use-cloud-btn"]')).not.toBeNull();

    // Choose Merge -> preserves both books & uploads
    (host.querySelector('[data-testid="sync-switch-merge-btn"]') as HTMLButtonElement).click();
    await vi.waitFor(() => {
      expect(store.getActiveSyncSourceId()).toBe('webdav:nas');
    });
    expect((await getPersistedProgressIndex()).map((e) => e.bookId)).toEqual([
      'bk_local_extra',
      'bk_from_nas',
    ]);

    // 5. Switch to Local-only -> preserves local progressIndex & shows toast
    select.value = '';
    select.dispatchEvent(new Event('change', { bubbles: true }));
    await vi.waitFor(() => {
      expect(store.getActiveSyncSourceId()).toBeNull();
      expect(toasted.some((m) => m.includes('kept locally'))).toBe(true);
    });
    expect((await getPersistedProgressIndex()).map((e) => e.bookId)).toContain('bk_from_nas');

    // 6. Re-enable WebDAV and remove active sync account -> falls back to Local-only cleanly preserving history
    select.value = 'webdav:nas';
    select.dispatchEvent(new Event('change', { bubbles: true }));
    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="sync-switch-merge-btn"]')).not.toBeNull();
    });
    (host.querySelector('[data-testid="sync-switch-merge-btn"]') as HTMLButtonElement).click();
    await vi.waitFor(() => {
      expect(store.getActiveSyncSourceId()).toBe('webdav:nas');
    });

    (host.querySelector('[data-testid="remove-conn-webdav:nas"]') as HTMLButtonElement).click();
    await confirmAction(host);
    await vi.waitFor(() => {
      expect(store.getActiveSyncSourceId()).toBeNull();
    });
    expect((await getPersistedProgressIndex()).map((e) => e.bookId)).toContain('bk_from_nas');
  });

  it('CloudConnectionsModal enables extended metadata catalog toggle and shows traffic confirmation warning before scanning', async () => {
    const fb2Sample = `<?xml version="1.0" encoding="utf-8"?><FictionBook><description><title-info><author><first-name>Ursula</first-name><last-name>Le Guin</last-name></author><book-title>Earthsea</book-title><sequence name="Earthsea Cycle" number="1"/><lang>en</lang></title-info></description><body><section><p>Text</p></section></body></FictionBook>`;
    const fb2Bytes = new TextEncoder().encode(fb2Sample);
    const store = new ConnectionStore({
      storage: createMemoryKV(),
      providerFactoryOptions: {
        fetchFn: async (input, init) => {
          const method = (init?.method ?? 'GET').toUpperCase();
          const url = String(input);
          if (method === 'PROPFIND') {
            return new Response(
              `<?xml version="1.0" encoding="utf-8"?>
<d:multistatus xmlns:d="DAV:">
  <d:response><d:href>/dav/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>
  <d:response><d:href>/dav/earthsea.fb2</d:href><d:propstat><d:prop><d:getcontentlength>${fb2Bytes.byteLength}</d:getcontentlength><d:getlastmodified>Thu, 01 Jan 2026 00:00:00 GMT</d:getlastmodified><d:getetag>"e1"</d:getetag></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>
  <d:response><d:href>/dav/cached-unchanged.fb2</d:href><d:propstat><d:prop><d:getcontentlength>512</d:getcontentlength><d:getlastmodified>Thu, 01 Jan 2026 00:00:00 GMT</d:getlastmodified><d:getetag>"u1"</d:getetag></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>
</d:multistatus>`,
              { status: 207 }
            );
          }
          if (method === 'GET') {
            if (url.endsWith('/earthsea.fb2')) {
              return new Response(fb2Bytes, {
                status: 206,
                headers: {
                  'Content-Range': `bytes 0-${fb2Bytes.byteLength - 1}/${fb2Bytes.byteLength}`,
                },
              });
            }
            return new Response(null, { status: 404 });
          }
          if (method === 'MKCOL' || method === 'PUT') {
            return new Response(null, { status: 201 });
          }
          return new Response(null, { status: 405 });
        },
      },
    });
    store.upsertWebDavConnection({
      sourceId: 'webdav:nas-cat',
      displayName: 'Home NAS',
      baseUrl: 'http://localhost:8090/dav',
      booksRootPath: '',
      auth: { type: 'none' },
      metadataCatalogEnabled: false,
    });
    setConnectionStoreForTests(store);

    // Pre-populate 1 unchanged entry so confirmation dialog displays both 1 to-scan and 1 skipped!
    const mtimeMs = Date.parse('Thu, 01 Jan 2026 00:00:00 GMT');
    await saveLocalMetadataCatalog('webdav:nas-cat', {
      schemaVersion: 1,
      updatedAt: 1000,
      entries: [
        {
          path: 'cached-unchanged.fb2',
          size: 512,
          lastModified: mtimeMs,
          etagOrRev: 'u1',
          format: 'fb2',
          title: 'Unchanged Tome',
          authors: ['Same Author'],
          indexedAt: 1000,
        },
      ],
    });

    const notifications: string[] = [];
    render(
      h(CloudConnectionsModal, {
        open: true,
        onClose: () => {},
        onNotify: (msg: string) => notifications.push(msg),
      }),
      host
    );
    // Metadata catalog controls live in the connection's edit form now.
    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="edit-webdav-webdav:nas-cat"]')).not.toBeNull();
    });
    (host.querySelector('[data-testid="edit-webdav-webdav:nas-cat"]') as HTMLButtonElement).click();
    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="catalog-toggle-webdav:nas-cat"]')).not.toBeNull();
    });

    // Toggle opt-in catalog checkbox ON
    const toggle = host.querySelector(
      '[data-testid="catalog-toggle-webdav:nas-cat"]'
    ) as HTMLInputElement;
    expect(toggle.checked).toBe(false);
    toggle.checked = true;
    toggle.dispatchEvent(new Event('change', { bubbles: true }));
    await vi.waitFor(() => {
      expect(store.getConnection('webdav:nas-cat')?.metadataCatalogEnabled).toBe(true);
      expect(host.querySelector('[data-testid="scan-catalog-btn-webdav:nas-cat"]')).not.toBeNull();
    });

    // Click Scan / Update metadata catalog -> shows traffic confirmation dialog
    const scanBtn = host.querySelector(
      '[data-testid="scan-catalog-btn-webdav:nas-cat"]'
    ) as HTMLButtonElement;
    scanBtn.click();
    await vi.waitFor(() => {
      const dialog = host.querySelector('[data-testid="confirm-dialog"]');
      expect(dialog).not.toBeNull();
      expect(dialog?.textContent).toContain('1'); // 1 new/modified & 1 unchanged skipped
    });

    // Confirm scan -> finishes and indexes earthsea.fb2
    (host.querySelector('[data-testid="confirm-dialog-confirm"]') as HTMLButtonElement).click();
    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="confirm-dialog"]')).toBeNull();
      expect(notifications.some((m) => m.includes('1') && m.includes('2'))).toBe(true);
    });
  });
  it('CloudConnectionsModal persists WebDAV read-only setting and CloudBrowserView hides write controls when read-only', async () => {
    mockOfflineWebDav();
    const store = new ConnectionStore({ storage: createMemoryKV() });
    setConnectionStoreForTests(store);

    render(
      h(CloudConnectionsModal, {
        open: true,
        onClose: () => {},
      }),
      host
    );
    const select = await openAddConnection(host);
    select.value = 'webdav';
    select.dispatchEvent(new Event('change', { bubbles: true }));
    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="webdav-url-input"]')).not.toBeNull();
    });

    (host.querySelector('[data-testid="webdav-url-input"]') as HTMLInputElement).value =
      'http://localhost:8089/ro';
    (host.querySelector('[data-testid="webdav-url-input"]') as HTMLInputElement).dispatchEvent(
      new Event('input', { bubbles: true })
    );
    const roCheckbox = host.querySelector(
      '[data-testid="webdav-readonly-checkbox"]'
    ) as HTMLInputElement;
    expect(roCheckbox.checked).toBe(false);
    roCheckbox.checked = true;
    roCheckbox.dispatchEvent(new Event('change', { bubbles: true }));
    await vi.waitFor(() => {
      expect(roCheckbox.checked).toBe(true);
    });

    (host.querySelector('[data-testid="webdav-save-btn"]') as HTMLButtonElement).click();
    await vi.waitFor(() => {
      expect(store.getConnection('webdav:default')).toBeDefined();
    });

    const saved = store.getConnection('webdav:default');
    expect(saved?.providerType).toBe('webdav');
    if (saved?.providerType === 'webdav') {
      expect(saved.readOnly).toBe(true);
    }
    const provider = store.getBookSourceProvider('webdav:default')!;
    expect(provider.canWrite).toBe(false);

    // Render CloudBrowserView on read-only provider -> Upload / New Folder / ⋮ menus must NOT exist
    render(null, host);
    const roBrowserProvider: BookSourceProvider = {
      sourceId: 'webdav:default',
      providerType: 'webdav',
      displayName: 'RO NAS',
      canWrite: false,
      isAuthenticated: async () => true,
      authenticate: async () => {},
      logout: async () => {},
      listDirectory: async () => [
        {
          id: '1',
          name: 'ReadOnly.epub',
          relativePath: 'ReadOnly.epub',
          isFolder: false,
          size: 100,
          mtime: 1000,
        },
      ],
      getFileMeta: async () => null,
      downloadFileStream: async () => new ReadableStream(),
    };
    render(
      h(CloudBrowserView, {
        sourceProvider: roBrowserProvider,
        cachedBooks: [],
        progressIndex: [],
        busy: false,
        onBack: () => {},
        onOpenCloudBook: () => {},
        onCacheOrPinCloudBook: () => {},
      }),
      host
    );
    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="cloud-file-ReadOnly.epub"]')).not.toBeNull();
    });

    expect(host.querySelector('[data-testid="cloud-upload-btn"]')).toBeNull();
    expect(host.querySelector('[data-testid="cloud-new-folder-btn"]')).toBeNull();
    expect(host.querySelector('[data-testid="cloud-entry-menu-btn-ReadOnly.epub"]')).toBeNull();
  });
});
