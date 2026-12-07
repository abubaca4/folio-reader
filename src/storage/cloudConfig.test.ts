import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it } from 'vitest';
import {
  clearFolioDBDataForTests,
  computeCatalogSourceKey,
  ConnectionStore,
  DROPBOX_CLOUD_CONFIG_PATH,
  type DropboxKeyValueStorage,
  getMetadataCatalogSyncPath,
  parseCloudConfigJson,
  resetConnectionStoreForTests,
  resetFolioDBForTests,
  serializeCloudConfigJson,
  WEBDAV_CLOUD_CONFIG_PATH,
  WEBDAV_LEGACY_CLOUD_CONFIG_PATH,
} from './index';
import { WebDavProvider } from './webdav/WebDavProvider';

function createMemoryKv(): DropboxKeyValueStorage {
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

describe('cloud-config.json & ConnectionStore auto-apply', () => {
  afterEach(async () => {
    resetConnectionStoreForTests();
    await clearFolioDBDataForTests();
    await resetFolioDBForTests();
  });

  it('parses and serializes valid cloud-config.json payloads safely', () => {
    const encoded = serializeCloudConfigJson({
      schemaVersion: 1,
      booksSubfolder: '/Library/SciFi/',
      metadataCatalog: {
        enabled: true,
        lastIndexedAt: 123456,
        indexedCount: 42,
      },
      updatedAt: 999999,
    });
    const parsed = parseCloudConfigJson(encoded);
    expect(parsed).toEqual({
      schemaVersion: 1,
      booksSubfolder: 'Library/SciFi',
      metadataCatalog: {
        enabled: true,
        lastIndexedAt: 123456,
        indexedCount: 42,
      },
      updatedAt: 999999,
    });

    expect(parseCloudConfigJson(null)).toBeNull();
    expect(parseCloudConfigJson(new TextEncoder().encode('not-json'))).toBeNull();
    expect(parseCloudConfigJson(new TextEncoder().encode('{"schemaVersion":99}'))).toBeNull();
  });

  it('auto-applies Dropbox /.cloudreader/cloud-config.json subfolder & catalog toggle on OAuth callback only when user left subfolder empty', async () => {
    expect(DROPBOX_CLOUD_CONFIG_PATH).toBe('/.cloudreader/cloud-config.json');
    const remoteConfigBytes = serializeCloudConfigJson({
      schemaVersion: 1,
      booksSubfolder: 'SharedLibrary/Books',
      metadataCatalog: { enabled: true, lastIndexedAt: 1000, indexedCount: 5 },
      updatedAt: 2000,
    });

    const tokenKv = createMemoryKv();
    const pkceKv = createMemoryKv();
    const storageKv = createMemoryKv();

    const store = new ConnectionStore({
      storage: storageKv,
      providerFactoryOptions: {
        tokenStorage: tokenKv,
        pkceStorage: pkceKv,
        fetchFn: async (input, init) => {
          const url = String(input);
          if (url === 'https://api.dropboxapi.com/oauth2/token') {
            return new Response(
              JSON.stringify({
                access_token: 'dbx-access-1',
                expires_in: 3600,
                refresh_token: 'dbx-refresh-1',
              }),
              { status: 200 }
            );
          }
          if (url === 'https://api.dropboxapi.com/2/users/get_current_account') {
            return new Response(JSON.stringify({ email: 'reader@example.com' }), { status: 200 });
          }
          if (url === 'https://api.dropboxapi.com/2/files/list_folder') {
            const body = JSON.parse(String(init?.body ?? '{}')) as { path: string };
            if (body.path === '') {
              return new Response(
                JSON.stringify({
                  entries: [{ '.tag': 'folder', id: 'f-cr', name: '.cloudreader', path_display: '/.cloudreader' }],
                  has_more: false,
                }),
                { status: 200 }
              );
            }
            if (body.path === '/.cloudreader') {
              return new Response(
                JSON.stringify({
                  entries: [
                    {
                      '.tag': 'file',
                      id: 'f-cfg',
                      name: 'cloud-config.json',
                      path_display: '/.cloudreader/cloud-config.json',
                      size: remoteConfigBytes.byteLength,
                    },
                  ],
                  has_more: false,
                }),
                { status: 200 }
              );
            }
          }
          if (url === 'https://content.dropboxapi.com/2/files/download') {
            const arg = JSON.parse(
              new Headers(init?.headers).get('Dropbox-API-Arg') ?? '{}'
            ) as { path: string };
            if (arg.path === DROPBOX_CLOUD_CONFIG_PATH) {
              return new Response(new Uint8Array(remoteConfigBytes), { status: 200 });
            }
            return new Response('not found', { status: 409 });
          }
          if (url === 'https://content.dropboxapi.com/2/files/upload') {
            return new Response('{}', { status: 200 });
          }
          throw new Error(`Unexpected URL: ${url}`);
        },
      },
    });

    const pending = await store.createPendingDropboxAuth({
      sourceId: 'dropbox:default',
      appKey: 'test-app-key',
      booksSubfolder: '',
    });
    const stateParam = new URL(pending.url).searchParams.get('state');
    expect(stateParam).toBeTruthy();

    const outcome = await store.completeOAuthRedirectCallback(
      `http://localhost:5173/?code=authcode123&state=${encodeURIComponent(stateParam!)}`
    );
    expect(outcome.handled).toBe(true);
    expect(outcome.error).toBeUndefined();
    expect(outcome.appliedCloudConfigSubfolder).toBe('SharedLibrary/Books');

    const conn = store.getConnection('dropbox:default');
    expect(conn?.providerType).toBe('dropbox');
    if (conn?.providerType === 'dropbox') {
      expect(conn.booksSubfolder).toBe('SharedLibrary/Books');
      expect(conn.metadataCatalogEnabled).toBe(true);
      expect(conn.displayName).toBe('Dropbox (SharedLibrary/Books)');
    }
  });

  it('preserves user-chosen subfolder when connecting even if /.cloudreader/cloud-config.json specifies another', async () => {
    const remoteConfigBytes = serializeCloudConfigJson({
      schemaVersion: 1,
      booksSubfolder: 'RemoteDefault',
      metadataCatalog: { enabled: true },
      updatedAt: 2000,
    });
    const storageKv = createMemoryKv();
    const tokenKv = createMemoryKv();
    const pkceKv = createMemoryKv();

    const store = new ConnectionStore({
      storage: storageKv,
      providerFactoryOptions: {
        tokenStorage: tokenKv,
        pkceStorage: pkceKv,
        fetchFn: async (input, init) => {
          const url = String(input);
          if (url === 'https://api.dropboxapi.com/oauth2/token') {
            return new Response(JSON.stringify({ access_token: 'tok', expires_in: 3600 }), {
              status: 200,
            });
          }
          if (url === 'https://api.dropboxapi.com/2/users/get_current_account') {
            return new Response(JSON.stringify({ email: 'reader@example.com' }), { status: 200 });
          }
          if (url === 'https://api.dropboxapi.com/2/files/list_folder') {
            const body = JSON.parse(String(init?.body ?? '{}')) as { path: string };
            if (body.path === '') {
              return new Response(
                JSON.stringify({
                  entries: [{ '.tag': 'folder', id: 'f-cr', name: '.cloudreader', path_display: '/.cloudreader' }],
                  has_more: false,
                }),
                { status: 200 }
              );
            }
            if (body.path === '/.cloudreader') {
              return new Response(
                JSON.stringify({
                  entries: [
                    {
                      '.tag': 'file',
                      id: 'f-cfg',
                      name: 'cloud-config.json',
                      path_display: '/.cloudreader/cloud-config.json',
                      size: remoteConfigBytes.byteLength,
                    },
                  ],
                  has_more: false,
                }),
                { status: 200 }
              );
            }
          }
          if (url === 'https://content.dropboxapi.com/2/files/download') {
            return new Response(new Uint8Array(remoteConfigBytes), { status: 200 });
          }
          if (url === 'https://content.dropboxapi.com/2/files/upload') {
            return new Response('{}', { status: 200 });
          }
          throw new Error(`Unexpected URL: ${url}`);
        },
      },
    });

    const pending = await store.createPendingDropboxAuth({
      sourceId: 'dropbox:custom',
      appKey: 'test-app-key',
      booksSubfolder: 'ManualSub',
    });
    const stateParam = new URL(pending.url).searchParams.get('state')!;
    const outcome = await store.completeOAuthRedirectCallback(
      `http://localhost:5173/?code=abc&state=${encodeURIComponent(stateParam)}`
    );
    expect(outcome.appliedCloudConfigSubfolder).toBeUndefined();

    const conn = store.getConnection('dropbox:custom');
    if (conn?.providerType === 'dropbox') {
      expect(conn.booksSubfolder).toBe('ManualSub');
    }
  });

  it('reads/writes cloud-config.json inside the unified sync directory on WebDAV, falls back to legacy .folio-reader/, and isolates per-source catalog keys', async () => {
    const methodsCalled: Array<{ method: string; path: string }> = [];
    const serverFiles = new Map<string, Uint8Array>();

    const mockFetch: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      const method = (init?.method ?? 'GET').toUpperCase();
      methodsCalled.push({ method, path: url.pathname });

      if (method === 'MKCOL') {
        return new Response(null, { status: 201 });
      }
      if (method === 'PUT') {
        const body = init?.body;
        if (body instanceof Uint8Array) {
          serverFiles.set(url.pathname, body);
        } else if (body instanceof ArrayBuffer) {
          serverFiles.set(url.pathname, new Uint8Array(body));
        }
        return new Response(null, { status: 201 });
      }
      if (method === 'GET') {
        const data = serverFiles.get(url.pathname);
        if (!data) return new Response(null, { status: 404 });
        return new Response(new Uint8Array(data), { status: 200 });
      }
      return new Response(null, { status: 405 });
    };

    const webdav = new WebDavProvider({
      sourceId: 'webdav:nas',
      baseUrl: 'http://localhost:8080/dav',
      booksRootPath: 'Reading/SciFi',
      fetchFn: mockFetch,
    });

    // 1. Legacy .folio-reader/cloud-config.json fallback reads cleanly even before unified file exists
    const legacyBytes = serializeCloudConfigJson({
      schemaVersion: 1,
      booksSubfolder: 'Legacy/Books',
      metadataCatalog: { enabled: true },
      updatedAt: 1111,
    });
    serverFiles.set(`/dav/${WEBDAV_LEGACY_CLOUD_CONFIG_PATH}`, legacyBytes);
    const legacyRead = parseCloudConfigJson(await webdav.readCloudConfigFile());
    expect(legacyRead?.booksSubfolder).toBe('Legacy/Books');

    // 2. Writing cloud-config.json goes into unified .cloudreader/ WITHOUT creating .folio-reader/
    methodsCalled.length = 0;
    const payload = serializeCloudConfigJson({
      schemaVersion: 1,
      booksSubfolder: 'Reading/SciFi',
      metadataCatalog: { enabled: true },
      updatedAt: 5555,
    });
    await webdav.writeCloudConfigFile(payload);
    expect(serverFiles.has(`/dav/${WEBDAV_CLOUD_CONFIG_PATH}`)).toBe(true);
    expect(
      methodsCalled.some(
        (m) => m.method === 'MKCOL' && m.path.includes('.folio-reader')
      )
    ).toBe(false);
    expect(methodsCalled.some((m) => m.method === 'MOVE' || m.method === 'DELETE')).toBe(false);

    const readBack = parseCloudConfigJson(await webdav.readCloudConfigFile());
    expect(readBack?.booksSubfolder).toBe('Reading/SciFi');
    expect(readBack?.metadataCatalog.enabled).toBe(true);

    // 3. Deterministic per-source keys isolate multiple sources/subfolders on the same server
    const keySciFi = computeCatalogSourceKey({
      providerType: 'webdav',
      accountIdOrUrl: 'http://localhost:8080/dav/',
      booksSubfolder: 'Reading/SciFi',
    });
    const keyFantasy = computeCatalogSourceKey({
      providerType: 'webdav',
      accountIdOrUrl: 'http://localhost:8080/dav',
      booksSubfolder: 'Reading/Fantasy',
    });
    expect(keySciFi).not.toBe(keyFantasy);
    expect(getMetadataCatalogSyncPath(keySciFi)).not.toBe(getMetadataCatalogSyncPath(keyFantasy));

    // Changing subfolder in ConnectionStore updates config pointer without renaming server folders
    const store = new ConnectionStore({
      storage: createMemoryKv(),
      providerFactoryOptions: { fetchFn: mockFetch },
    });
    store.upsertWebDavConnection({
      sourceId: 'webdav:nas',
      baseUrl: 'http://localhost:8080/dav',
      booksRootPath: 'Reading/Fantasy',
      metadataCatalogEnabled: true,
    });
    const persistedOk = await store.persistCloudConfigForConnection('webdav:nas');
    expect(persistedOk).toBe(true);
    expect(methodsCalled.some((m) => m.method === 'MOVE')).toBe(false);

    const updatedRemote = parseCloudConfigJson(
      serverFiles.get(`/dav/${WEBDAV_CLOUD_CONFIG_PATH}`) ?? null
    );
    expect(updatedRemote?.booksSubfolder).toBe('Reading/Fantasy');

    // Read-only WebDAV share returning 403 silently skips remote config write without crashing
    const roStore = new ConnectionStore({
      storage: createMemoryKv(),
      providerFactoryOptions: {
        fetchFn: async () => new Response(null, { status: 403 }),
      },
    });
    roStore.upsertWebDavConnection({
      sourceId: 'webdav:ro',
      baseUrl: 'http://localhost:8080/ro',
      booksRootPath: 'PublicBooks',
    });
    await expect(roStore.persistCloudConfigForConnection('webdav:ro')).resolves.toBe(false);
  });
});
