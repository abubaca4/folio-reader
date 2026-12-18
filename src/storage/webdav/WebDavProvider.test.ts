import 'fake-indexeddb/auto';
import { Window } from 'happy-dom';
import { h, render } from 'preact';
import { describe, expect, it, vi } from 'vitest';
import { gunzipSync, gzipSync } from 'node:zlib';
import type { HeavyComputeAdapter } from '@/platform/types';
import { CloudConnectionsModal } from '@/components/library/CloudConnectionsModal';
import {
  clearFolioDBDataForTests,
  clearPersistedSyncCache,
  clearSyncQueue,
  ConnectionStore,
  parseSourceUri,
  resolveCloudHistorySource,
  displaySourcePath,
  getCachedDirectoryListing,
  putCachedDirectoryListing,
  type DropboxKeyValueStorage,
  isBlockedMixedContentWebDavUrl,
  putBookMetadata,
  putBookState,
  resetConnectionStoreForTests,
  resetFolioDBForTests,
  setConnectionStoreForTests,
} from '@/storage';
import { CloudStorageError } from '@/storage/errors';
import { CloudSyncEngine, computeSampledContentHash } from '@/sync';
import type { BookMetadata } from '@/types/book';
import { WebDavProvider } from './WebDavProvider';

if (typeof DOMParser === 'undefined') {
  const domWindow = new Window();
  globalThis.DOMParser = domWindow.DOMParser as unknown as typeof DOMParser;
}

const nodeCompute: HeavyComputeAdapter = {
  async sha256Hex(data) {
    const bytes = data instanceof Blob ? new Uint8Array(await data.arrayBuffer()) : data;
    const crypto = await import('node:crypto');
    return crypto.createHash('sha256').update(bytes).digest('hex');
  },
  async gzipCompress(data) {
    return new Uint8Array(gzipSync(data));
  },
  async gzipDecompress(data) {
    return new Uint8Array(gunzipSync(data));
  },
};

function buildPropfindListingXml(
  selfHref: string,
  children: Array<{ href: string; isFolder: boolean; size?: number }>
): string {
  const response = (href: string, props: string) =>
    `<d:response><d:href>${href}</d:href><d:propstat><d:prop>${props}</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`;
  return `<?xml version="1.0" encoding="utf-8"?><d:multistatus xmlns:d="DAV:">${response(
    selfHref,
    '<d:resourcetype><d:collection/></d:resourcetype>'
  )}${children
    .map((child) =>
      response(
        child.href,
        child.isFolder
          ? '<d:resourcetype><d:collection/></d:resourcetype>'
          : `<d:resourcetype/><d:getcontentlength>${child.size ?? 0}</d:getcontentlength>`
      )
    )
    .join('')}</d:multistatus>`;
}

function parentPathname(pathname: string): string {
  const trimmed = pathname.replace(/\/+$/, '');
  return trimmed.slice(0, trimmed.lastIndexOf('/') + 1);
}

function createMemoryStorage(): DropboxKeyValueStorage {
  const map = new Map<string, string>();
  return {
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => {
      map.set(k, v);
    },
    removeItem: (k) => {
      map.delete(k);
    },
  };
}

describe('WebDavProvider & WebDAV Integration', () => {
  it('clears previous WebDAV listings on an account change but keeps them on password rotation', async () => {
    const store = new ConnectionStore({ storage: createMemoryStorage() });
    const update = (username: string, password: string) =>
      store.upsertWebDavConnection({
        baseUrl: 'https://nas.example/dav',
        sourceId: 'webdav:listing',
        auth: { type: 'basic', username, password },
      });
    const { sourceId } = update('reader', 'previous');
    await putCachedDirectoryListing(sourceId, '', []);
    update('reader', 'changed');
    expect(await getCachedDirectoryListing(sourceId, '')).not.toBeNull();
    update('other', 'changed');
    await vi.waitFor(async () => expect(await getCachedDirectoryListing(sourceId, '')).toBeNull());
  });

  it('resolves WebDAV history by login and host across devices, independent of password or local ID', () => {
    const store = new ConnectionStore({ storage: createMemoryStorage() });
    const auth = { type: 'basic' as const, username: 'reader', password: 'changed' };
    store.upsertWebDavConnection({
      sourceId: 'webdav:default',
      baseUrl: 'https://other.example/dav',
      auth,
    });
    store.upsertWebDavConnection({
      sourceId: 'webdav:home',
      baseUrl: 'https://nas.example:8443/dav',
      auth,
    });
    const remote = new WebDavProvider({
      baseUrl: 'https://NAS.example:8443/dav',
      auth: { ...auth, password: 'previous' },
    });
    const uri = remote.formatSourceUri('Books/Title.epub');
    const resolve = (path: string) =>
      resolveCloudHistorySource(
        store.getBookSourceProviders(),
        'webdav:default',
        parseSourceUri(path)
      );
    expect(displaySourcePath(uri)).toBe('WebDAV · reader@nas.example:8443 · /Books/Title.epub');
    expect(resolve(uri)?.sourceId).toBe('webdav:home');
    expect(resolve('reader@webdav:/Books/Title.epub')).toBeUndefined();
    expect(resolve(uri.replace('8443', '9000'))).toBeUndefined();
    expect(resolve(uri.replace('reader', 'another'))).toBeUndefined();
  });

  it('parses namespace-varied PROPFIND XML, decodes Cyrillic UTF-8 hrefs, skips queried folder, and preserves case', async () => {
    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      expect(init?.method).toBe('PROPFIND');
      const headers = new Headers(init?.headers);
      expect(headers.get('Depth')).toBe('1');
      // Verify UTF-8 Basic auth encoding for non-ASCII password
      expect(headers.get('Authorization')).toMatch(/^Basic /);
      const decodedCreds = Buffer.from(
        headers.get('Authorization')!.slice('Basic '.length),
        'base64'
      ).toString('utf8');
      expect(decodedCreds).toBe('алиса:пароль_123');
      expect(url).toBe('https://nas.local:8443/webdav/Library/SciFi/');

      const xml = `<?xml version="1.0" encoding="utf-8"?>
<multistatus xmlns="DAV:" xmlns:lp1="DAV:" xmlns:dav="DAV:">
  <response>
    <href>/webdav/Library/SciFi/</href>
    <propstat>
      <prop>
        <resourcetype><collection/></resourcetype>
        <getlastmodified>Wed, 01 Oct 2026 10:00:00 GMT</getlastmodified>
      </prop>
      <status>HTTP/1.1 200 OK</status>
    </propstat>
  </response>
  <dav:response>
    <dav:href>https://nas.local:8443/webdav/Library/SciFi/%D0%A4%D0%B0%D0%BD%D1%82%D0%B0%D1%81%D1%82%D0%B8%D0%BA%D0%B0/</dav:href>
    <dav:propstat>
      <dav:prop>
        <dav:resourcetype><dav:collection/></dav:resourcetype>
        <lp1:getetag>"folder-1"</lp1:getetag>
      </dav:prop>
      <dav:status>HTTP/1.1 200 OK</dav:status>
    </dav:propstat>
  </dav:response>
  <D:response xmlns:D="DAV:">
    <D:href>/webdav/Library/SciFi/%D0%A2%D1%80%D1%83%D0%B4%D0%BD%D0%BE%20%D0%B1%D1%8B%D1%82%D1%8C%20%D0%B1%D0%BE%D0%B3%D0%BE%D0%BC.fb2</D:href>
    <D:propstat>
      <D:prop>
        <D:resourcetype/>
        <lp1:getcontentlength>98765</lp1:getcontentlength>
        <D:getlastmodified>Thu, 02 Oct 2026 14:30:00 GMT</D:getlastmodified>
        <D:getetag>W/"etag-book-1"</D:getetag>
      </D:prop>
      <D:status>HTTP/1.1 200 OK</D:status>
    </D:propstat>
    <D:propstat>
      <D:prop><D:missingprop/></D:prop>
      <D:status>HTTP/1.1 404 Not Found</D:status>
    </D:propstat>
  </D:response>
</multistatus>`;
      return new Response(xml, { status: 207, headers: { 'Content-Type': 'application/xml' } });
    });

    const provider = new WebDavProvider({
      sourceId: 'webdav:nas1',
      displayName: 'Home NAS',
      baseUrl: 'https://nas.local:8443/webdav/',
      booksRootPath: '/Library/',
      auth: { type: 'basic', username: 'алиса', password: 'пароль_123' },
      fetchFn: fetchMock,
    });

    const entries = await provider.listDirectory('SciFi');
    expect(entries).toHaveLength(2);
    expect(entries[0]).toEqual({
      id: '/webdav/Library/SciFi/Фантастика',
      name: 'Фантастика',
      relativePath: 'SciFi/Фантастика',
      isFolder: true,
      size: 0,
      mtime: 0,
      eTag: 'folder-1',
    });
    expect(entries[1]).toEqual({
      id: '/webdav/Library/SciFi/Трудно быть богом.fb2',
      name: 'Трудно быть богом.fb2',
      relativePath: 'SciFi/Трудно быть богом.fb2',
      isFolder: false,
      size: 98765,
      mtime: Date.parse('Thu, 02 Oct 2026 14:30:00 GMT'),
      eTag: 'etag-book-1',
    });
    expect(provider.formatSourceUri('SciFi/Трудно быть богом.fb2')).toBe(
      '%D0%B0%D0%BB%D0%B8%D1%81%D0%B0~nas.local%3A8443@webdav:/SciFi/Трудно быть богом.fb2'
    );
  });

  it('supports getFileMeta (PROPFIND + HEAD fallback) and streaming GET downloadFileStream', async () => {
    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      if (init?.method === 'PROPFIND' && url.endsWith('/Book%20Case.epub')) {
        return new Response('Method Not Allowed', { status: 405 });
      }
      if (init?.method === 'HEAD' && url.endsWith('/Book%20Case.epub')) {
        return new Response(null, {
          status: 200,
          headers: {
            'Content-Length': '123456',
            'Last-Modified': 'Fri, 03 Oct 2026 08:00:00 GMT',
            ETag: '"head-etag-9"',
          },
        });
      }
      if (init?.method === 'PROPFIND' && url.endsWith('/Missing.epub')) {
        return new Response('Not Found', { status: 404 });
      }
      if (init?.method === 'GET' && url.endsWith('/Book%20Case.epub')) {
        return new Response(new Uint8Array([10, 20, 30, 40, 50]), { status: 200 });
      }
      throw new Error(`Unexpected call: ${init?.method} ${url}`);
    });

    const provider = new WebDavProvider({
      baseUrl: 'http://localhost:8080/dav',
      fetchFn: fetchMock,
    });

    const meta = await provider.getFileMeta('Book Case.epub');
    expect(meta).toEqual({
      id: '/dav/Book Case.epub',
      name: 'Book Case.epub',
      relativePath: 'Book Case.epub',
      isFolder: false,
      size: 123456,
      mtime: Date.parse('Fri, 03 Oct 2026 08:00:00 GMT'),
      eTag: 'head-etag-9',
    });
    expect(await provider.getFileMeta('Missing.epub')).toBeNull();

    const stream = await provider.downloadFileStream('Book Case.epub');
    const reader = stream.getReader();
    const chunks: Uint8Array[] = [];
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value) chunks.push(value);
    }
    expect(chunks.reduce((sum, c) => sum + c.byteLength, 0)).toBe(5);
  });

  it('creates sync collections via MKCOL only when absent from the parent listing, PUTs/GETs/DELETEs, and maps HTTP & network errors', async () => {
    const collections = new Set<string>();
    const files = new Map<string, Uint8Array>();
    const mkcolAttempts: string[] = [];

    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const pathname = new URL(String(input)).pathname;
      const method = init?.method ?? 'GET';

      if (method === 'PROPFIND') {
        if (pathname !== '/dav/' && !collections.has(pathname)) {
          return new Response('Not found', { status: 404 });
        }
        const children = [...collections]
          .filter((c) => c !== pathname && parentPathname(c) === pathname)
          .map((href) => ({ href, isFolder: true }));
        return new Response(buildPropfindListingXml(pathname, children), { status: 207 });
      }
      if (method === 'MKCOL') {
        mkcolAttempts.push(pathname);
        if (collections.has(pathname)) {
          return new Response('Already exists', { status: 405 });
        }
        collections.add(pathname);
        return new Response(null, { status: 201 });
      }
      if (method === 'PUT') {
        files.set(pathname, new Uint8Array(init?.body as Uint8Array));
        return new Response(null, { status: 201 });
      }
      if (method === 'GET') {
        const hit = files.get(pathname);
        if (!hit) return new Response('Not found', { status: 404 });
        return new Response(new Uint8Array(hit), { status: 200 });
      }
      if (method === 'DELETE') {
        if (!files.has(pathname)) return new Response('Not found', { status: 404 });
        files.delete(pathname);
        return new Response(null, { status: 204 });
      }
      throw new Error(`Unexpected ${method} ${pathname}`);
    });

    // Pre-populate /.cloudreader/ so it appears in the /dav/ parent listing (must not MKCOL it)
    collections.add('/dav/.cloudreader/');

    const provider = new WebDavProvider({
      baseUrl: 'https://nas.example.com/dav',
      fetchFn: fetchMock,
    });

    expect(await provider.readSyncFile('progress-index.json.gz')).toBeNull();
    const payload = new TextEncoder().encode('hello-webdav');
    await provider.writeSyncFile('fonts/custom.woff2', payload, 'font/woff2');
    expect(collections.has('/dav/.cloudreader/fonts/')).toBe(true);
    // Existing .cloudreader/ was seen in the parent listing: MKCOL only for the missing fonts/
    expect(mkcolAttempts).toEqual(['/dav/.cloudreader/fonts/']);
    expect(await provider.readSyncFile('fonts/custom.woff2')).toEqual(payload);
    await provider.deleteSyncFile('fonts/custom.woff2');
    expect(await provider.readSyncFile('fonts/custom.woff2')).toBeNull();
    // Idempotent delete
    await expect(provider.deleteSyncFile('fonts/custom.woff2')).resolves.toBeUndefined();

    // Error mapping matrix
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const statusCases: Array<[number, CloudStorageError['code']]> = [
        [401, 'AUTH_EXPIRED'],
        [403, 'MISSING_PERMISSIONS'],
        [404, 'NOT_FOUND'],
        [409, 'CONFLICT'],
        [412, 'CONFLICT'],
        [507, 'INSUFFICIENT_SPACE'],
        [429, 'RATE_LIMITED'],
        [503, 'SERVER_ERROR'],
      ];
      for (const [status, code] of statusCases) {
        const pErr = new WebDavProvider({
          baseUrl: 'https://nas.example.com/dav',
          fetchFn: async () => new Response('err', { status }),
        });
        let caught: unknown;
        try {
          await pErr.listDirectory('');
        } catch (err) {
          caught = err;
        }
        expect(caught).toBeInstanceOf(CloudStorageError);
        expect((caught as CloudStorageError).code).toBe(code);
      }

      const netErrProvider = new WebDavProvider({
        baseUrl: 'https://nas.example.com/dav',
        fetchFn: async () => {
          throw new TypeError('Failed to fetch');
        },
      });
      await expect(netErrProvider.testConnection()).rejects.toMatchObject({
        code: 'NETWORK_ERROR',
      });
    } finally {
      errSpy.mockRestore();
      warnSpy.mockRestore();
    }
  });

  it('forwards versioned GET and conditional PUT through the lazy connection provider', async () => {
    const fetchFn = vi.fn<typeof fetch>();
    const store = new ConnectionStore({
      storage: createMemoryStorage(),
      providerFactoryOptions: { fetchFn },
    });
    const conn = store.upsertWebDavConnection({
      baseUrl: 'https://nas.test/dav',
      syncFolder: 'sync',
    });
    const provider = store.getSyncProvider(conn.sourceId)!;
    const path = 'progress-index.json.gz';
    const bytes = Uint8Array.of(23);
    expect(fetchFn).not.toHaveBeenCalled();
    fetchFn.mockResolvedValueOnce(new Response(null, { status: 404 }));
    expect(await provider.readVersionedSyncFile!(path)).toEqual({ data: null, version: null });
    fetchFn
      .mockResolvedValueOnce(new Response(buildPropfindListingXml('/dav/', []), { status: 207 })) // parent listing: sync/ absent
      .mockResolvedValueOnce(new Response(null, { status: 201 })) // MKCOL
      .mockResolvedValueOnce(new Response(null, { status: 201 }));
    await provider.writeVersionedSyncFile!(path, bytes, null, 'application/gzip');
    const headersAt = (i: number) => new Headers(fetchFn.mock.calls[i]![1]?.headers);
    expect(fetchFn.mock.calls[1]).toMatchObject(['https://nas.test/dav/', { method: 'PROPFIND' }]);
    expect(headersAt(1).get('Depth')).toBe('1');
    expect(fetchFn.mock.calls[2]).toMatchObject([
      'https://nas.test/dav/sync/',
      { method: 'MKCOL' },
    ]);
    expect(headersAt(3).get('If-None-Match')).toBe('*');
    expect(headersAt(3).has('If-Match')).toBe(false);
    expect(headersAt(3).get('Content-Type')).toBe('application/gzip');
    fetchFn.mockResolvedValueOnce(new Response(bytes, { headers: { ETag: '"r1"' } }));
    const snapshot = await provider.readVersionedSyncFile!(path);
    expect(snapshot).toEqual({ data: bytes, version: '"r1"' });
    expect(fetchFn.mock.calls[4]).toMatchObject([
      `https://nas.test/dav/sync/${path}`,
      { method: 'GET', cache: 'no-store' },
    ]);
    fetchFn.mockResolvedValueOnce(new Response(null, { status: 204 }));
    await provider.writeVersionedSyncFile!(path, bytes, snapshot.version);
    expect(fetchFn.mock.calls[5]).toMatchObject([
      `https://nas.test/dav/sync/${path}`,
      { method: 'PUT', body: bytes },
    ]);
    expect(headersAt(5).get('If-Match')).toBe('"r1"');
    expect(headersAt(5).has('If-None-Match')).toBe(false);
    for (const [expected, status] of [
      [null, 412],
      ['"stale"', 412],
      ['"deleted"', 404],
      ['"changed"', 409],
    ] as const) {
      fetchFn.mockResolvedValueOnce(new Response(null, { status }));
      await expect(provider.writeVersionedSyncFile!(path, bytes, expected)).rejects.toMatchObject({
        status,
        code: 'CONFLICT',
      });
    }
    expect(fetchFn).toHaveBeenCalledTimes(10);
  });

  it.each([null, 'W/"weak"', 'unquoted', '*', '"a", "b"'])(
    'refuses unsafe WebDAV validator %s',
    async (etag) => {
      const fetchFn = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(new Response('existing', { headers: etag ? { ETag: etag } : {} }));
      const provider = new WebDavProvider({ baseUrl: 'https://nas.test/dav', fetchFn });
      await expect(provider.readVersionedSyncFile('progress-index.json.gz')).rejects.toThrow(
        /strong ETag/
      );
      if (etag)
        await expect(
          provider.writeVersionedSyncFile('progress-index.json.gz', Uint8Array.of(1), etag)
        ).rejects.toThrow(/strong ETag/);
      expect(fetchFn).toHaveBeenCalledTimes(1);
    }
  );

  it('completes full CloudSyncEngine roundtrip over WebDavProvider and supports CloudConnectionsModal add/test/save', async () => {
    await clearFolioDBDataForTests();
    resetFolioDBForTests();
    resetConnectionStoreForTests();
    await clearPersistedSyncCache();
    await clearSyncQueue();

    const collections = new Set<string>();
    const davFiles = new Map<string, Uint8Array>();
    const versions = new Map<string, string>();
    let revision = 0;

    const mockServerFetch: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      const method = init?.method ?? 'GET';
      const path = url.pathname;

      if (method === 'PROPFIND') {
        if (path !== '/dav/' && !collections.has(path)) {
          return new Response(null, { status: 404 });
        }
        const children = [
          ...[...collections]
            .filter((c) => c !== path && parentPathname(c) === path)
            .map((href) => ({ href, isFolder: true })),
          ...[...davFiles.keys()]
            .filter((f) => parentPathname(f) === path)
            .map((href) => ({ href, isFolder: false, size: davFiles.get(href)!.byteLength })),
        ];
        return new Response(buildPropfindListingXml(path, children), { status: 207 });
      }
      if (method === 'MKCOL') {
        if (collections.has(path)) return new Response(null, { status: 405 });
        collections.add(path);
        return new Response(null, { status: 201 });
      }
      if (method === 'PUT') {
        const headers = new Headers(init?.headers);
        if (
          (headers.get('If-None-Match') === '*' && davFiles.has(path)) ||
          (headers.has('If-Match') && headers.get('If-Match') !== versions.get(path))
        ) {
          return new Response(null, { status: 412 });
        }
        versions.set(path, `"${++revision}"`);
        davFiles.set(path, new Uint8Array(init?.body as Uint8Array));
        return new Response(null, { status: 201 });
      }
      if (method === 'GET') {
        const hit = davFiles.get(path);
        return hit
          ? new Response(new Uint8Array(hit), { headers: { ETag: versions.get(path)! } })
          : new Response(null, { status: 404 });
      }
      if (method === 'DELETE') {
        if (!davFiles.has(path)) return new Response(null, { status: 404 });
        davFiles.delete(path);
        versions.delete(path);
        return new Response(null, { status: 204 });
      }
      return new Response(null, { status: 500 });
    };

    const store = new ConnectionStore({
      storage: createMemoryStorage(),
      sessionStorage: createMemoryStorage(),
      providerFactoryOptions: { fetchFn: mockServerFetch },
    });
    setConnectionStoreForTests(store);

    // 1. UI: CloudConnectionsModal lets user add & test WebDAV server cleanly alongside Dropbox
    const host = document.createElement('div');
    document.body.appendChild(host);
    try {
      render(h(CloudConnectionsModal, { open: true, onClose: () => {} }), host);
      await vi.waitFor(() => {
        expect(host.querySelector('[data-testid="add-connection-btn"]')).not.toBeNull();
      });

      (host.querySelector('[data-testid="add-connection-btn"]') as HTMLButtonElement).click();
      await vi.waitFor(() => {
        expect(host.querySelector('[data-testid="add-provider-type-select"]')).not.toBeNull();
      });

      // Default Add Connection dropdown shows Dropbox + description
      const providerSelect = host.querySelector(
        '[data-testid="add-provider-type-select"]'
      ) as HTMLSelectElement;
      expect(providerSelect).not.toBeNull();
      expect(providerSelect.value).toBe('dropbox');
      expect(
        host.querySelector('[data-testid="provider-type-description"]')?.textContent
      ).toContain('OAuth');
      expect(host.querySelector('[data-testid="add-dropbox-form"]')).not.toBeNull();
      expect(host.querySelector('[data-testid="add-webdav-form"]')).toBeNull();

      // Switch provider dropdown to WebDAV -> renders WebDAV form with empty subfolder default
      providerSelect.value = 'webdav';
      providerSelect.dispatchEvent(new Event('change', { bubbles: true }));
      await vi.waitFor(() => {
        expect(host.querySelector('[data-testid="webdav-name-input"]')).not.toBeNull();
      });

      expect(host.querySelector('[data-testid="add-dropbox-form"]')).toBeNull();
      const nameIn = host.querySelector('[data-testid="webdav-name-input"]') as HTMLInputElement;
      const urlIn = host.querySelector('[data-testid="webdav-url-input"]') as HTMLInputElement;
      const rootIn = host.querySelector('[data-testid="webdav-root-input"]') as HTMLInputElement;
      expect(rootIn.value).toBe('');
      expect(rootIn.placeholder).toBe('Books');
      nameIn.value = 'Synology NAS';
      nameIn.dispatchEvent(new Event('input', { bubbles: true }));
      urlIn.value = 'https://nas.local/dav';
      urlIn.dispatchEvent(new Event('input', { bubbles: true }));
      rootIn.value = 'Books';
      rootIn.dispatchEvent(new Event('input', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 20));

      (host.querySelector('[data-testid="webdav-test-btn"]') as HTMLButtonElement).click();
      const deadline = Date.now() + 2000;
      while (!host.querySelector('[data-testid="webdav-test-success"]') && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 15));
      }
      expect(host.querySelector('[data-testid="webdav-test-error"]')).toBeNull();
      expect(host.querySelector('[data-testid="webdav-test-success"]')).not.toBeNull();

      (host.querySelector('[data-testid="webdav-save-btn"]') as HTMLButtonElement).click();
      await vi.waitFor(() => {
        expect(host.querySelector('[data-testid="conn-card-webdav:default"]')).not.toBeNull();
      });
    } finally {
      render(null, host);
      host.remove();
    }

    // 2. SyncEngine roundtrip using LazyWebDavProvider from ConnectionStore
    store.setActiveSyncSourceId('webdav:default');
    const syncProvider = store.getActiveSyncProvider()!;
    expect(syncProvider.providerType).toBe('webdav');

    const contentBlob = new Blob(['webdav book binary payload']);
    const contentHash = await computeSampledContentHash(contentBlob);
    const metaA: BookMetadata = {
      pathHash: 'wd-book-a',
      relativePath: 'cloud/webdav:default/Fiction/Dune.epub',
      fileName: 'Dune.epub',
      format: 'epub',
      title: 'Dune',
      authors: ['Frank Herbert'],
      genres: [],
      chapterCount: 3,
      totalChars: 6000,
      fileSize: contentBlob.size,
      isPinned: false,
      lastOpenedAt: 50_000,
      addedAt: 40_000,
      sourceId: 'webdav:default',
      sourceUri: 'nas.local@webdav:/Fiction/Dune.epub',
      contentHash,
      toc: [],
    };
    await putBookMetadata(metaA);
    await putBookState({
      pathHash: metaA.pathHash,
      updatedAt: 55_000,
      percent: 42.5,
      anchor: {
        chapterId: 'ch-1',
        chapterIndex: 1,
        blockIndex: 3,
        charOffset: 10,
        contextBefore: 'before ',
        contextAfter: 'after',
        globalPercent: 42.5,
        updatedAt: 55_000,
      },
      bookmarks: [],
    });

    const engineA = new CloudSyncEngine({
      getSyncProvider: () => store.getActiveSyncProvider(),
      compute: nodeCompute,
      isOnline: () => true,
      now: () => 60_000,
    });
    await engineA.markBookStateDirty(metaA.pathHash);
    const pushRes = await engineA.syncNow({ forcePull: true });
    expect(pushRes.outcome).toBe('synced');
    expect(davFiles.has('/dav/.cloudreader/progress-index.json.gz')).toBe(true);

    // Wipe Device B DB and pull cleanly via same WebDavProvider
    await clearFolioDBDataForTests();
    await clearPersistedSyncCache();
    await clearSyncQueue();
    resetFolioDBForTests();

    const engineB = new CloudSyncEngine({
      getSyncProvider: () => store.getActiveSyncProvider(),
      compute: nodeCompute,
      isOnline: () => true,
      now: () => 70_000,
    });
    const pullRes = await engineB.syncNow({ forcePull: true });
    expect(pullRes.outcome).toBe('synced');
    expect(pullRes.pulledBooks).toBe(1);

    const cachedIdx = await engineB.getCachedOrLoadProgressIndex();
    expect(cachedIdx).toHaveLength(1);
    expect(cachedIdx[0]!.sourceUri).toBe('nas.local@webdav:/Fiction/Dune.epub');
    expect(cachedIdx[0]!.p).toBe(42.5);
    expect(cachedIdx[0]!.anchor?.chapterId).toBe('ch-1');
  });

  it('enforces trailing slashes, HTTPS mixed-content checks, two-step testConnection MKCOL, and PUT 409 retry', async () => {
    // 1. Mixed-content check blocks non-local http:// from https:// pages while allowing localhost
    expect(isBlockedMixedContentWebDavUrl('http://nas.local/dav', 'https:')).toBe(true);
    expect(isBlockedMixedContentWebDavUrl('https://nas.local/dav', 'https:')).toBe(false);
    expect(isBlockedMixedContentWebDavUrl('http://localhost:8080/dav', 'https:')).toBe(false);
    expect(isBlockedMixedContentWebDavUrl('http://127.0.0.1:8080/dav', 'https:')).toBe(false);
    expect(isBlockedMixedContentWebDavUrl('http://nas.local/dav', 'http:')).toBe(false);

    // 2. Two-step testConnection(): base 207, parent listings show Library exists but
    // Fiction is missing -> MKCOL only for the missing segment (no 405 for Library)
    const trace: string[] = [];
    const autoMkcolProvider = new WebDavProvider({
      baseUrl: 'https://nas.example.com/dav',
      booksRootPath: 'Library/Fiction',
      fetchFn: async (input, init) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        trace.push(`${method} ${url}`);
        if (method === 'PROPFIND' && url === 'https://nas.example.com/dav/') {
          return new Response(
            buildPropfindListingXml('/dav/', [{ href: '/dav/Library/', isFolder: true }]),
            { status: 207 }
          );
        }
        if (method === 'PROPFIND' && url === 'https://nas.example.com/dav/Library/') {
          return new Response(buildPropfindListingXml('/dav/Library/', []), { status: 207 });
        }
        if (method === 'MKCOL' && url === 'https://nas.example.com/dav/Library/Fiction/') {
          return new Response('', { status: 201 });
        }
        throw new Error(`Unexpected ${method} ${url}`);
      },
    });
    await expect(autoMkcolProvider.testConnection()).resolves.toBeUndefined();
    expect(trace).toEqual([
      'PROPFIND https://nas.example.com/dav/',
      'PROPFIND https://nas.example.com/dav/Library/',
      'PROPFIND https://nas.example.com/dav/',
      'MKCOL https://nas.example.com/dav/Library/Fiction/',
    ]);

    // 3. Read-only subfolder where MKCOL returns 403 -> SUBFOLDER_CREATE_FAILED
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const readOnlyProvider = new WebDavProvider({
        baseUrl: 'https://nas.example.com/dav',
        booksRootPath: 'MissingBooks',
        fetchFn: async (input, init) => {
          const url = String(input);
          const method = init?.method ?? 'GET';
          if (method === 'PROPFIND' && url === 'https://nas.example.com/dav/') {
            return new Response(buildPropfindListingXml('/dav/', []), { status: 207 });
          }
          if (method === 'PROPFIND' && url === 'https://nas.example.com/dav/MissingBooks/') {
            return new Response('', { status: 404 });
          }
          if (method === 'MKCOL' && url === 'https://nas.example.com/dav/MissingBooks/') {
            return new Response('Forbidden', { status: 403 });
          }
          return new Response('', { status: 500 });
        },
      });
      await expect(readOnlyProvider.testConnection()).rejects.toMatchObject({
        code: 'SUBFOLDER_CREATE_FAILED',
      });
    } finally {
      errSpy.mockRestore();
    }

    // 4. writeSyncFile retries MKCOL + PUT when initial PUT hits 409 Conflict
    let putCount = 0;
    let mkcolCount = 0;
    const retryProvider = new WebDavProvider({
      baseUrl: 'https://nas.example.com/dav',
      fetchFn: async (input, init) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        if (method === 'MKCOL') {
          expect(url.endsWith('/')).toBe(true);
          mkcolCount += 1;
          return new Response('', { status: 201 });
        }
        if (method === 'PUT') {
          putCount += 1;
          if (putCount === 1) {
            return new Response('Missing parent collection', { status: 409 });
          }
          return new Response('', { status: 201 });
        }
        return new Response('', { status: 404 });
      },
    });
    await expect(
      retryProvider.writeSyncFile('settings.json', new TextEncoder().encode('{}'))
    ).resolves.toBeUndefined();
    expect(mkcolCount).toBe(2);
    expect(putCount).toBe(2);

    // 5. Binary custom assets under assets/<id> create /.cloudreader/assets/ via MKCOL and support GET/DELETE
    const mkcolUrls: string[] = [];
    const storedAssetPayloads = new Map<string, Uint8Array>();
    const assetProvider = new WebDavProvider({
      baseUrl: 'https://nas.example.com/dav',
      fetchFn: async (input, init) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        if (method === 'MKCOL') {
          mkcolUrls.push(url);
          return new Response('', { status: 201 });
        }
        if (method === 'PUT') {
          storedAssetPayloads.set(url, new Uint8Array(init?.body as Uint8Array));
          return new Response('', { status: 201 });
        }
        if (method === 'GET') {
          const hit = storedAssetPayloads.get(url);
          return hit
            ? new Response(hit.slice(), { status: 200 })
            : new Response('', { status: 404 });
        }
        if (method === 'DELETE') {
          const existed = storedAssetPayloads.delete(url);
          return new Response('', { status: existed ? 204 : 404 });
        }
        return new Response('', { status: 500 });
      },
    });
    const fontBytes = new Uint8Array([0, 1, 0, 0, 9, 8, 7]);
    await assetProvider.writeSyncFile('assets/font-MyFont.woff2', fontBytes, 'font/woff2');
    expect(mkcolUrls).toContain('https://nas.example.com/dav/.cloudreader/');
    expect(mkcolUrls).toContain('https://nas.example.com/dav/.cloudreader/assets/');
    const fetchedAsset = await assetProvider.readSyncFile('assets/font-MyFont.woff2');
    expect(fetchedAsset).toEqual(fontBytes);
    await assetProvider.deleteSyncFile('assets/font-MyFont.woff2');
    expect(await assetProvider.readSyncFile('assets/font-MyFont.woff2')).toBeNull();

    // 6. downloadFileRange sends Range header, parses 206 Content-Range/ETag/Last-Modified, handles 200 fallback and 416
    const rangeProvider = new WebDavProvider({
      baseUrl: 'https://nas.example.com/dav',
      fetchFn: async (_input, init) => {
        const hdrs = new Headers(init?.headers);
        const range = hdrs.get('Range');
        if (range === 'bytes=0-3') {
          return new Response(new Uint8Array([10, 20, 30, 40]), {
            status: 206,
            headers: {
              'Content-Range': 'bytes 0-3/10',
              ETag: '"v1"',
              'Last-Modified': 'Fri, 03 Oct 2026 08:00:00 GMT',
            },
          });
        }
        if (range === 'bytes=99-105') {
          return new Response('Range Not Satisfiable', { status: 416 });
        }
        return new Response(new Uint8Array([1, 2, 3]), { status: 200 });
      },
    });
    const r206 = await rangeProvider.downloadFileRange('Book.epub', { startByte: 0, endByte: 3 });
    expect(r206.status).toBe(206);
    expect(r206.totalSize).toBe(10);
    expect(r206.eTag).toBe('"v1"');
    expect(r206.lastModified).toBe(Date.parse('Fri, 03 Oct 2026 08:00:00 GMT'));
    await expect(
      rangeProvider.downloadFileRange('Book.epub', { startByte: 99, endByte: 105 })
    ).rejects.toMatchObject({ code: 'RANGE_NOT_SATISFIABLE', status: 416 });
  });

  it('rejects a file at the configured books path without attempting MKCOL', async () => {
    const fetchFn = vi.fn<typeof fetch>(async (_url, init) => {
      const children =
        new Headers(init?.headers).get('Depth') === '1'
          ? [{ href: '/dav/Books', isFolder: false }]
          : [];
      return new Response(buildPropfindListingXml('/dav/', children), { status: 207 });
    });
    const provider = new WebDavProvider({
      baseUrl: 'https://nas.test/dav',
      booksRootPath: 'Books',
      fetchFn,
    });
    await expect(provider.testConnection()).rejects.toMatchObject({ code: 'INVALID_PATH' });
    expect(fetchFn.mock.calls.map(([, init]) => init?.method)).toEqual(['PROPFIND', 'PROPFIND']);
  });

  it.each([
    '<html><body>Sign in</body></html>',
    '<d:multistatus xmlns:d="DAV:"><d:response>',
    buildPropfindListingXml('/dav/', [{ href: '/dav/Books/', isFolder: true }]).replace(
      /200 OK(?=<\/d:status><\/d:propstat><\/d:response><\/d:multistatus>)/,
      '403 Forbidden'
    ),
  ])('checks the target itself when a parent listing is inconclusive', async (listing) => {
    const fetchFn = vi.fn<typeof fetch>(async (url, init) => {
      if (new Headers(init?.headers).get('Depth') === '1') {
        return new Response(listing, { status: 200 });
      }
      const isBooks = new URL(String(url)).pathname === '/dav/Books/';
      return new Response(buildPropfindListingXml(isBooks ? '/dav/Books/' : '/dav/', []), {
        status: 207,
      });
    });
    const provider = new WebDavProvider({
      baseUrl: 'https://nas.test/dav',
      booksRootPath: 'Books',
      fetchFn,
    });
    await expect(provider.testConnection()).resolves.toBeUndefined();
    expect(
      fetchFn.mock.calls.map(([url, init]) => [
        new URL(String(url)).pathname,
        init?.method,
        new Headers(init?.headers).get('Depth'),
      ])
    ).toEqual([
      ['/dav/', 'PROPFIND', '0'],
      ['/dav/', 'PROPFIND', '1'],
      ['/dav/Books/', 'PROPFIND', '0'],
    ]);
  });

  it('reports access denied at a target the parent listing cannot verify', async () => {
    const fetchFn = vi.fn<typeof fetch>(async (url, init) => {
      if (new URL(String(url)).pathname === '/dav/Books/') {
        return new Response('Forbidden', { status: 403 });
      }
      return new Headers(init?.headers).get('Depth') === '1'
        ? new Response('<html><body>Sign in</body></html>')
        : new Response(buildPropfindListingXml('/dav/', []), { status: 207 });
    });
    const provider = new WebDavProvider({
      baseUrl: 'https://nas.test/dav',
      booksRootPath: 'Books',
      fetchFn,
    });
    await expect(provider.testConnection()).rejects.toMatchObject({ code: 'MISSING_PERMISSIONS' });
    expect(fetchFn.mock.calls.map(([, init]) => init?.method)).toEqual([
      'PROPFIND',
      'PROPFIND',
      'PROPFIND',
    ]);
  });

  it('supports createFolder (MKCOL), uploadFile (PUT), renameEntry (MOVE + Destination + Overwrite: F), deleteEntry, and read-only guard', async () => {
    const requests: Array<{ method: string; url: string; headers: Headers }> = [];
    const writable = new WebDavProvider({
      baseUrl: 'https://nas.example.com/dav',
      booksRootPath: 'Library',
      fetchFn: async (input, init) => {
        const url = String(input);
        const method = (init?.method ?? 'GET').toUpperCase();
        const hdrs = new Headers(init?.headers);
        requests.push({ method, url, headers: hdrs });

        if (method === 'PROPFIND') {
          const self = new URL(url).pathname;
          const children =
            self === '/dav/Library/' ? [{ href: '/dav/Library/Existing/', isFolder: true }] : [];
          return new Response(buildPropfindListingXml(self, children), { status: 207 });
        }
        if (method === 'MKCOL' && url.includes('/Existing/')) {
          return new Response('', { status: 405 });
        }
        if (method === 'MOVE' && hdrs.get('Destination')?.includes('Taken.epub')) {
          return new Response('', { status: 412 });
        }
        if (method === 'DELETE' && url.includes('Locked.fb2')) {
          return new Response('', { status: 403 });
        }
        return new Response('', { status: 201 });
      },
    });

    expect(writable.canWrite).toBe(true);

    // 1. createFolder -> parent listing first, then MKCOL with trailing slash;
    // a name already in the parent listing is CONFLICT without any MKCOL
    await writable.createFolder('SciFi', 'New Folder');
    expect(requests.at(-2)).toMatchObject({
      method: 'PROPFIND',
      url: 'https://nas.example.com/dav/Library/SciFi/',
    });
    expect(requests.at(-1)).toMatchObject({
      method: 'MKCOL',
      url: 'https://nas.example.com/dav/Library/SciFi/New%20Folder/',
    });
    await expect(writable.createFolder('', 'Existing')).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(requests.some((r) => r.method === 'MKCOL' && r.url.includes('/Existing/'))).toBe(false);
    await expect(writable.createFolder('', '../Bad')).rejects.toMatchObject({
      code: 'INVALID_PATH',
    });

    // 2. uploadFile -> PUT with progress
    const upProg: number[] = [];
    await writable.uploadFile(
      'SciFi',
      new File([new Uint8Array([10, 20, 30])], 'Новый Файл.fb2', {
        type: 'application/x-fictionbook+xml',
      }),
      (loaded) => upProg.push(loaded)
    );
    expect(upProg).toEqual([0, 3]);
    expect(requests.at(-1)?.method).toBe('PUT');
    expect(requests.at(-1)?.url).toBe(
      'https://nas.example.com/dav/Library/SciFi/%D0%9D%D0%BE%D0%B2%D1%8B%D0%B9%20%D0%A4%D0%B0%D0%B9%D0%BB.fb2'
    );

    // 3. renameEntry -> MOVE with encoded Destination URL, Overwrite: F, trailing / for folders
    await writable.renameEntry('SciFi/Old Name.fb2', 'New Name.fb2', false);
    const fileMove = requests.at(-1)!;
    expect(fileMove.method).toBe('MOVE');
    expect(fileMove.url).toBe('https://nas.example.com/dav/Library/SciFi/Old%20Name.fb2');
    expect(fileMove.headers.get('Destination')).toBe(
      'https://nas.example.com/dav/Library/SciFi/New%20Name.fb2'
    );
    expect(fileMove.headers.get('Overwrite')).toBe('F');

    await writable.renameEntry('SciFi/Old Folder', 'Renamed Folder', true);
    const folderMove = requests.at(-1)!;
    expect(folderMove.method).toBe('MOVE');
    expect(folderMove.url).toBe('https://nas.example.com/dav/Library/SciFi/Old%20Folder/');
    expect(folderMove.headers.get('Destination')).toBe(
      'https://nas.example.com/dav/Library/SciFi/Renamed%20Folder/'
    );
    expect(folderMove.headers.get('Overwrite')).toBe('F');

    await expect(writable.renameEntry('SciFi/Old.epub', 'Taken.epub', false)).rejects.toMatchObject(
      {
        code: 'CONFLICT',
      }
    );

    // 4. deleteEntry -> DELETE (trailing / for folders) + 403 mapping
    await writable.deleteEntry('SciFi/Renamed Folder', true);
    expect(requests.at(-1)).toMatchObject({
      method: 'DELETE',
      url: 'https://nas.example.com/dav/Library/SciFi/Renamed%20Folder/',
    });
    await expect(writable.deleteEntry('Locked.fb2', false)).rejects.toMatchObject({
      code: 'MISSING_PERMISSIONS',
    });

    // 5. readOnly option enforces canWrite=false and blocks all writes before network
    const readOnlyProvider = new WebDavProvider({
      baseUrl: 'https://nas.example.com/dav',
      readOnly: true,
      fetchFn: async () => {
        throw new Error('Should not execute network calls when readOnly is true');
      },
    });
    expect(readOnlyProvider.canWrite).toBe(false);
    await expect(readOnlyProvider.createFolder('', 'Folder')).rejects.toMatchObject({
      code: 'MISSING_PERMISSIONS',
    });

    // 6. PROPFIND, HEAD, and GET requests always pass cache: 'no-store' to avoid stale HTTP caching
    const observedCacheModes: Array<{ method: string; cache?: RequestCache }> = [];
    const noCacheProvider = new WebDavProvider({
      baseUrl: 'https://nas.example.com/dav',
      fetchFn: async (_input, init) => {
        const method = (init?.method ?? 'GET').toUpperCase();
        observedCacheModes.push({ method, cache: init?.cache });
        if (method === 'PROPFIND') {
          return new Response(
            `<?xml version="1.0"?><d:multistatus xmlns:d="DAV:"><d:response><d:href>/dav/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>`,
            { status: 207 }
          );
        }
        return new Response(new Uint8Array([1, 2, 3]), { status: 200 });
      },
    });
    await noCacheProvider.listDirectory('');
    await noCacheProvider.getSyncFileMeta('progress-index.json.gz');
    await noCacheProvider.downloadFileStream('Book.fb2');
    expect(observedCacheModes.map((m) => [m.method, m.cache])).toEqual([
      ['PROPFIND', 'no-store'],
      ['HEAD', 'no-store'],
      ['GET', 'no-store'],
    ]);
  });
});
