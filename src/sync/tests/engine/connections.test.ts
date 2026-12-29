import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createMemoryKV } from '@/storage/tests/memoryKeyValue';
import {
  applyRemoteSyncedSettings,
  ConnectionStore,
  loadSyncedSettings,
  resetAllSettingsToDefaults,
} from '@/storage';
import { computeCatalogSourceKey, serializeCloudConfigJson } from '@/storage/cloudConfig';
import { CloudSyncEngine } from '../../syncEngine';

describe('ConnectionStore & OAuth PKCE callback', () => {
  beforeEach(() => window.history.replaceState(null, '', '/'));

  it('registers multiple sources and restores the app route after the Dropbox callback', async () => {
    const fetchMock = vi.fn<typeof fetch>(
      async () =>
        new Response(
          JSON.stringify({
            access_token: 'tok-access',
            refresh_token: 'tok-refresh',
            expires_in: 14400,
            account_id: 'dbid:ALEX123456',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
    );

    const store = new ConnectionStore({
      storage: createMemoryKV(),
      sessionStorage: createMemoryKV(),
      providerFactoryOptions: {
        fetchFn: fetchMock,
        tokenStorage: createMemoryKV(),
        pkceStorage: createMemoryKV(),
        now: () => 1_000_000,
      },
    });

    // Multi-account support
    store.upsertDropboxConnection({
      sourceId: 'dropbox:work',
      displayName: 'Work Dropbox',
      appKey: 'key-work',
      booksSubfolder: 'WorkBooks',
    });

    window.history.replaceState(null, '', '#/settings');
    const authReq = await store.createPendingDropboxAuth({
      sourceId: 'dropbox:personal',
      displayName: 'Personal Dropbox',
      appKey: 'key-personal',
      redirectUri: 'https://user.github.io/folio-reader/',
    });
    // Pending sign-in must not appear in the registry until the OAuth
    // callback succeeds (an aborted redirect leaves no zombie connection).
    expect(store.getConnection('dropbox:personal')).toBeUndefined();
    expect(store.getBookSourceProviders()).toHaveLength(1);

    const replacedUrls: string[] = [];
    const callbackUrl = `https://user.github.io/folio-reader/?code=pkce_code_99&state=${encodeURIComponent(
      authReq.state
    )}`;
    const result = await store.completeOAuthRedirectCallback(callbackUrl, (next) => {
      replacedUrls.push(next);
    });

    expect(result).toEqual({ handled: true, sourceId: 'dropbox:dbid:ALEX123456' });
    expect(replacedUrls).toEqual(['/folio-reader/#/settings']);
    expect(store.getActiveSyncSourceId()).toBe('dropbox:dbid:ALEX123456');
    expect(store.getConnection('dropbox:dbid:ALEX123456')).toMatchObject({
      displayName: 'Personal Dropbox',
      appKey: 'key-personal',
    });
    expect(store.getBookSourceProviders()).toHaveLength(2);
    expect(await store.getBookSourceProvider('dropbox:dbid:ALEX123456')?.isAuthenticated()).toBe(
      true
    );
    expect(store.getActiveSyncProvider()?.providerType).toBe('dropbox');

    // Non-OAuth startup URL returns handled: false without modifying URL.
    expect(
      await store.completeOAuthRedirectCallback('https://user.github.io/folio-reader/#/library')
    ).toEqual({ handled: false });
  });

  it('leaves no Dropbox connection when the sign-in is abandoned or denied', async () => {
    const fetchMock = vi.fn<typeof fetch>(
      async () =>
        new Response(JSON.stringify({ access_token: 'tok', expires_in: 14400 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
    );
    const store = new ConnectionStore({
      storage: createMemoryKV(),
      sessionStorage: createMemoryKV(),
      providerFactoryOptions: {
        fetchFn: fetchMock,
        tokenStorage: createMemoryKV(),
        pkceStorage: createMemoryKV(),
        now: () => 1_000_000,
      },
    });

    window.history.replaceState(null, '', '#/library');
    const pending = await store.createPendingDropboxAuth({
      sourceId: 'dropbox:personal',
      displayName: 'Personal Dropbox',
      appKey: 'key-personal',
      booksSubfolder: 'Books',
    });
    // Redirect has not happened/completed yet (e.g. corporate firewall
    // blocked it): nothing may be persisted to the connection list.
    expect(store.listConnections()).toEqual([]);

    const state = new URL(pending.url).searchParams.get('state')!;
    const replace = vi.fn();
    const outcome = await store.completeOAuthRedirectCallback(
      `http://localhost:5173/?keep=yes&error=access_denied&error_description=user+denied&state=${encodeURIComponent(state)}#/cloud/dropbox%3Aother?path=Books`,
      replace
    );
    expect(outcome.handled).toBe(true);
    expect(outcome.error).toBeTruthy();
    expect(replace).toHaveBeenCalledWith('/?keep=yes#/cloud/dropbox%3Aother?path=Books');
    expect(store.listConnections()).toEqual([]);
    expect(store.getBookSourceProviders()).toEqual([]);
  });

  it('leaves no new Dropbox connection when the code exchange fails', async () => {
    const fetchMock = vi.fn<typeof fetch>(
      async () =>
        new Response('{"error":"invalid_grant"}', {
          status: 400,
          headers: { 'Content-Type': 'application/json' },
        })
    );
    const store = new ConnectionStore({
      storage: createMemoryKV(),
      sessionStorage: createMemoryKV(),
      providerFactoryOptions: {
        fetchFn: fetchMock,
        tokenStorage: createMemoryKV(),
        pkceStorage: createMemoryKV(),
        now: () => 1_000_000,
      },
    });

    const returnHash = '#/cloud/dropbox%3Aother?path=Books%2FSeries';
    window.history.replaceState(null, '', returnHash);
    const pending = await store.createPendingDropboxAuth({
      sourceId: 'dropbox:personal',
      appKey: 'key-personal',
      booksSubfolder: 'Books',
    });
    const state = new URL(pending.url).searchParams.get('state')!;
    const replace = vi.fn();
    const outcome = await store.completeOAuthRedirectCallback(
      `http://localhost:5173/?code=bad_code&state=${encodeURIComponent(state)}`,
      replace
    );
    expect(outcome.handled).toBe(true);
    expect(outcome.error).toBeTruthy();
    expect(replace).toHaveBeenCalledExactlyOnceWith(`/${returnHash}`);
    expect(store.listConnections()).toEqual([]);
  });

  it('records the WebDAV catalog toggle in synced settings and applies pulled flags to the matching connection', async () => {
    resetAllSettingsToDefaults();
    const fetchMock = vi.fn<typeof fetch>(async () => new Response('', { status: 200 }));
    const makeStore = () =>
      new ConnectionStore({
        storage: createMemoryKV(),
        sessionStorage: createMemoryKV(),
        providerFactoryOptions: {
          fetchFn: fetchMock,
          tokenStorage: createMemoryKV(),
          pkceStorage: createMemoryKV(),
          now: () => 5000,
        },
      });
    const sourceKey = computeCatalogSourceKey({
      providerType: 'webdav',
      accountIdOrUrl: 'https://nas.example.com/webdav',
      booksSubfolder: 'Books',
    });

    // Device 1: enabling the catalog records the flag into synced settings
    // (the payload that travels through the active Dropbox sync backend).
    const device1 = makeStore();
    device1.upsertWebDavConnection({
      sourceId: 'webdav:nas',
      baseUrl: 'https://nas.example.com/webdav/',
      booksRootPath: 'Books',
    });
    await device1.setMetadataCatalogEnabled('webdav:nas', true);
    expect(device1.getConnection('webdav:nas')?.metadataCatalogEnabled).toBe(true);
    const payload = loadSyncedSettings();
    expect(payload.metadataCatalogSources?.[sourceKey]).toEqual({ enabled: true, updatedAt: 5000 });

    // Device 2: same WebDAV connection created before the toggle, syncing
    // via Dropbox. Pulling the settings payload + applying flags enables it
    // without opening the WebDAV cloud-config.
    resetAllSettingsToDefaults();
    const device2 = makeStore();
    device2.upsertWebDavConnection({
      sourceId: 'webdav:nas',
      baseUrl: 'https://nas.example.com/webdav/',
      booksRootPath: 'Books',
    });
    expect(device2.getConnection('webdav:nas')?.metadataCatalogEnabled).toBe(false);
    applyRemoteSyncedSettings(payload, 5000);
    device2.applyMetadataCatalogFlags(loadSyncedSettings().metadataCatalogSources);
    expect(device2.getConnection('webdav:nas')?.metadataCatalogEnabled).toBe(true);

    // A later remote disable propagates the same way.
    await device1.setMetadataCatalogEnabled('webdav:nas', false);
    const payload2 = loadSyncedSettings();
    resetAllSettingsToDefaults();
    applyRemoteSyncedSettings(payload2, 5000);
    device2.applyMetadataCatalogFlags(loadSyncedSettings().metadataCatalogSources);
    expect(device2.getConnection('webdav:nas')?.metadataCatalogEnabled).toBe(false);
  });

  it('keeps a WebDAV connection listed when the server password changed (401 everywhere)', async () => {
    const storage = createMemoryKV();
    // Server-side password was rotated: every request with the stored
    // credentials now fails authentication.
    const fetchMock = vi.fn<typeof fetch>(
      async () => new Response('Unauthorized', { status: 401 })
    );
    const factoryOptions = {
      fetchFn: fetchMock,
      tokenStorage: createMemoryKV(),
      pkceStorage: createMemoryKV(),
      now: () => 7000,
    };
    const store = new ConnectionStore({
      storage,
      sessionStorage: createMemoryKV(),
      providerFactoryOptions: factoryOptions,
    });
    store.upsertWebDavConnection({
      sourceId: 'webdav:nas',
      baseUrl: 'https://nas.example.com/webdav',
      booksRootPath: 'Books',
      auth: { type: 'basic', username: 'alice', password: 'old-password' },
    });
    store.setActiveSyncSourceId('webdav:nas');

    const provider = store.getBookSourceProvider('webdav:nas');
    expect(provider).toBeTruthy();
    await expect(provider!.authenticate()).rejects.toBeTruthy();

    const engine = new CloudSyncEngine({
      getSyncProvider: () => store.getSyncProvider('webdav:nas'),
      getActiveSyncSourceId: () => store.getActiveSyncSourceId(),
      getBookSourceProviders: () => store.getBookSourceProviders(),
      now: () => 7000,
    });
    await expect(
      engine.probeSyncBackend(store.getSyncProvider('webdav:nas')!, 'webdav:nas')
    ).rejects.toBeTruthy();

    // Nothing removes or disables the connection on auth failure.
    expect(store.listConnections()).toHaveLength(1);
    expect(store.getConnection('webdav:nas')).toMatchObject({
      providerType: 'webdav',
      enabled: true,
      auth: { type: 'basic', username: 'alice', password: 'old-password' },
    });
    expect(store.getBookSourceProviders()).toHaveLength(1);
    expect(store.getActiveSyncSourceId()).toBe('webdav:nas');

    // And it survives a registry reload (sanitize round-trip).
    const reloaded = new ConnectionStore({
      storage,
      sessionStorage: createMemoryKV(),
      providerFactoryOptions: factoryOptions,
    });
    expect(reloaded.getConnection('webdav:nas')).toMatchObject({
      providerType: 'webdav',
      enabled: true,
    });
    expect(reloaded.getActiveSyncSourceId()).toBe('webdav:nas');
  });

  it('keeps the synced catalog flag when a read-only source opens with an older cloud config', async () => {
    resetAllSettingsToDefaults();
    try {
      const config = (updatedAt: number) =>
        new TextDecoder().decode(
          serializeCloudConfigJson({
            schemaVersion: 1,
            booksSubfolder: 'Books',
            metadataCatalog: { enabled: false },
            updatedAt,
          })
        );
      const fetchFn = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(new Response(config(1_000)))
        .mockResolvedValueOnce(new Response(config(6_000)));
      const store = new ConnectionStore({
        storage: createMemoryKV(),
        providerFactoryOptions: { fetchFn },
      });
      const source = store.upsertWebDavConnection({
        sourceId: 'webdav:read-only',
        baseUrl: 'https://nas.example.com/webdav',
        booksRootPath: 'Books',
        readOnly: true,
      });
      const sourceKey = computeCatalogSourceKey({
        providerType: 'webdav',
        accountIdOrUrl: source.baseUrl,
        booksSubfolder: source.booksRootPath,
      });
      const flags = { [sourceKey]: { enabled: true, updatedAt: 5_000 } };
      applyRemoteSyncedSettings({ metadataCatalogSources: flags }, 5_000);
      store.applyMetadataCatalogFlags(flags);
      expect((await store.applyRemoteCloudConfig(source.sourceId)).found).toBe(true);
      expect(store.getConnection(source.sourceId)?.metadataCatalogEnabled).toBe(true);
      expect(loadSyncedSettings().metadataCatalogSources).toEqual(flags);
      expect((await store.applyRemoteCloudConfig(source.sourceId)).found).toBe(true);
      expect(store.getConnection(source.sourceId)?.metadataCatalogEnabled).toBe(false);
      expect(loadSyncedSettings().metadataCatalogSources?.[sourceKey]).toEqual({
        enabled: false,
        updatedAt: 6_000,
      });
      expect(fetchFn.mock.calls.map(([, init]) => init?.method)).toEqual(['GET', 'GET']);
    } finally {
      resetAllSettingsToDefaults();
    }
  });
});
