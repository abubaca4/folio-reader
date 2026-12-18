import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ConnectionStore } from '../connectionStore';
import {
  clearOneDriveAccount,
  finishOneDriveLogin,
  getOneDriveToken,
  startOneDriveLogin,
} from './oneDriveAuth';

vi.mock('./oneDriveAuth', () => ({
  startOneDriveLogin: vi.fn(async () => {}),
  finishOneDriveLogin: vi.fn(async () => ({
    accountId: 'account-one',
    canReadDrive: false,
    canWriteBooks: false,
  })),
  getOneDriveToken: vi.fn(async () => 'graph-token'),
  clearOneDriveAccount: vi.fn(async () => {}),
}));

const clientId = '11111111-2222-4333-8444-555555555555';
const callback =
  'https://reader.test/nested/folio/?keep=yes#code=some-code&state=msal-state&session_state=session';

function memoryStorage() {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => {
      values.set(key, value);
    },
    removeItem: (key: string) => {
      values.delete(key);
    },
  };
}

function setup() {
  const options = { storage: memoryStorage(), sessionStorage: memoryStorage() };
  return { options, store: new ConnectionStore(options) };
}

beforeEach(() => {
  vi.clearAllMocks();
  window.history.replaceState(null, '', '/');
});
afterEach(() => vi.restoreAllMocks());

describe('OneDrive connection registry', () => {
  it('hydrates a Microsoft fragment across reload, keeps sync opt-in, and binds auth to the selected account', async () => {
    const { store, options } = setup();
    const returnHash = '#/cloud/onedrive%3Aprevious?path=Fiction%2FBooks';
    window.history.replaceState(null, '', returnHash);
    await store.createPendingOneDriveAuth({ clientId, booksSubfolder: '/Книги//' });
    expect(startOneDriveLogin).toHaveBeenCalledWith(
      clientId,
      expect.stringMatching(/\/$/),
      undefined,
      false,
      'app'
    );
    expect(store.listConnections()).toEqual([]);

    const restarted = new ConnectionStore(options);
    const replace = vi.fn();
    const outcome = await restarted.completeOAuthRedirectCallback(callback, replace);
    expect(outcome).toMatchObject({
      handled: true,
      providerType: 'onedrive',
      sourceId: 'onedrive:account-one',
    });
    expect(replace).toHaveBeenNthCalledWith(1, '/nested/folio/?keep=yes');
    expect(replace).toHaveBeenLastCalledWith(`/nested/folio/?keep=yes${returnHash}`);
    expect(finishOneDriveLogin).toHaveBeenCalledWith(
      clientId,
      'https://reader.test/nested/folio/',
      '#code=some-code&state=msal-state&session_state=session'
    );
    const sourceId = outcome.sourceId!;
    expect(restarted.getConnection(sourceId)).toMatchObject({
      accountId: 'account-one',
      booksRoot: 'app',
      booksSubfolder: 'Книги',
    });
    expect(restarted.getActiveSyncSourceId()).toBeNull();
    const bookSource = restarted.getBookSourceProvider(sourceId);
    expect(bookSource?.canWrite).toBe(true);
    expect(await bookSource?.isAuthenticated()).toBe(true);
    expect(getOneDriveToken).toHaveBeenCalledWith(clientId, expect.any(String), 'account-one', {
      booksRoot: 'app',
      canWriteBooks: false,
      forceRefresh: false,
    });
    expect(restarted.getSyncProvider(sourceId)).toBe(bookSource);
    await restarted.removeConnection(sourceId);
    expect(clearOneDriveAccount).toHaveBeenCalledWith(clientId, expect.any(String), 'account-one');
    expect(restarted.listConnections()).toEqual([]);
  });

  it('does not replace the existing account on reconnect or consume the same callback twice', async () => {
    const { store } = setup();
    const replace = vi.fn();
    await store.createPendingOneDriveAuth({ clientId, booksSubfolder: '' });
    const { sourceId } = await store.completeOAuthRedirectCallback(callback, replace);
    const original = store.getConnection(sourceId!);
    await store.createPendingOneDriveAuth({ clientId, booksSubfolder: '', sourceId });
    expect(startOneDriveLogin).toHaveBeenLastCalledWith(
      clientId,
      expect.any(String),
      'account-one',
      false,
      'app'
    );
    vi.mocked(finishOneDriveLogin).mockResolvedValueOnce({
      accountId: 'other-account',
      canReadDrive: false,
      canWriteBooks: false,
    });
    expect(await store.completeOAuthRedirectCallback(callback, replace)).toMatchObject({
      error: 'account_mismatch',
    });
    expect(store.getConnection(sourceId!)).toEqual(original);
    await store.completeOAuthRedirectCallback(callback, replace);
    expect(finishOneDriveLogin).toHaveBeenCalledTimes(2);
  });

  it('upgrades the existing source only after Microsoft grants write access, without changing active sync', async () => {
    const { store } = setup();
    const replace = vi.fn();
    await store.createPendingOneDriveAuth({
      clientId,
      booksSubfolder: 'Книги',
      booksRoot: 'drive',
    });
    vi.mocked(finishOneDriveLogin).mockResolvedValueOnce({
      accountId: 'account-one',
      canReadDrive: true,
      canWriteBooks: false,
    });
    const { sourceId } = await store.completeOAuthRedirectCallback(callback, replace);
    store.setActiveSyncSourceId(sourceId!);
    window.history.replaceState(null, '', '#/settings');
    await store.createPendingOneDriveAuth({
      clientId,
      booksSubfolder: '',
      sourceId,
      canWriteBooks: true,
    });
    expect(startOneDriveLogin).toHaveBeenLastCalledWith(
      clientId,
      expect.any(String),
      'account-one',
      true,
      'drive'
    );
    expect(await store.completeOAuthRedirectCallback(callback, replace)).toMatchObject({
      error: 'write_not_granted',
    });
    expect(replace).toHaveBeenLastCalledWith('/nested/folio/?keep=yes#/settings');
    expect(store.getBookSourceProvider(sourceId!)?.canWrite).toBe(false);
    await store.createPendingOneDriveAuth({
      clientId,
      booksSubfolder: '',
      sourceId,
      canWriteBooks: true,
    });
    vi.mocked(finishOneDriveLogin).mockResolvedValueOnce({
      accountId: 'account-one',
      canReadDrive: true,
      canWriteBooks: true,
    });
    expect(await store.completeOAuthRedirectCallback(callback, replace)).toMatchObject({
      sourceId,
    });
    expect(store.getBookSourceProvider(sourceId!)?.canWrite).toBe(true);
    expect(store.getConnection(sourceId!)).toMatchObject({
      booksSubfolder: 'Книги',
      canWriteBooks: true,
    });
    expect(store.getActiveSyncSourceId()).toBe(sourceId);
    expect(store.listConnections()).toHaveLength(1);
  });

  it('keeps legacy drive settings and applies an edited root only after any needed consent', async () => {
    const { store, options } = setup();
    const sourceId = 'onedrive:legacy';
    options.storage.setItem(
      'folio-reader-connections-v1',
      JSON.stringify({
        connections: [
          {
            sourceId,
            providerType: 'onedrive',
            clientId,
            booksSubfolder: 'Legacy',
            accountId: 'account-one',
            enabled: true,
            canWriteBooks: true,
          },
        ],
        activeSyncSourceId: sourceId,
      })
    );
    expect(store.getConnection(sourceId)).toMatchObject({
      booksRoot: 'drive',
      canWriteBooks: true,
    });
    expect(
      await store.updateOneDriveConnection({
        sourceId,
        booksRoot: 'app',
        booksSubfolder: '/Книги/',
        canWriteBooks: false,
      })
    ).toBe('saved');
    expect(startOneDriveLogin).not.toHaveBeenCalled();
    const app = store.getConnection(sourceId);
    expect(app).toMatchObject({ booksRoot: 'app', booksSubfolder: 'Книги' });

    const drive = {
      sourceId,
      booksRoot: 'drive',
      booksSubfolder: 'New drive folder',
      canWriteBooks: false,
    } as const;
    expect(await store.updateOneDriveConnection(drive)).toBe('redirecting');
    expect(startOneDriveLogin).toHaveBeenLastCalledWith(
      clientId,
      expect.any(String),
      'account-one',
      false,
      'drive'
    );
    const replace = vi.fn();
    expect(await store.completeOAuthRedirectCallback(callback, replace)).toMatchObject({
      error: 'login_failed',
    });
    expect(store.getConnection(sourceId)).toEqual(app);

    await store.updateOneDriveConnection(drive);
    vi.mocked(finishOneDriveLogin).mockResolvedValueOnce({
      accountId: 'account-one',
      canReadDrive: true,
      canWriteBooks: false,
    });
    expect(await store.completeOAuthRedirectCallback(callback, replace)).toMatchObject({
      sourceId,
    });
    expect(store.getConnection(sourceId)).toMatchObject(drive);
    expect(store.getBookSourceProvider(sourceId)?.canWrite).toBe(false);
    expect(store.getActiveSyncSourceId()).toBe(sourceId);
  });

  it('renames a connection and re-authenticates under a new client ID preserving the name', async () => {
    const { store, options } = setup();
    const sourceId = 'onedrive:legacy';
    options.storage.setItem(
      'folio-reader-connections-v1',
      JSON.stringify({
        connections: [
          {
            sourceId,
            providerType: 'onedrive',
            displayName: 'OneDrive',
            clientId,
            booksSubfolder: 'Legacy',
            accountId: 'account-one',
            enabled: true,
            canWriteBooks: true,
          },
        ],
        activeSyncSourceId: sourceId,
      })
    );
    expect(
      await store.updateOneDriveConnection({
        sourceId,
        booksRoot: 'drive',
        booksSubfolder: 'Legacy',
        canWriteBooks: true,
        displayName: 'Renamed OD',
      })
    ).toBe('saved');
    expect(store.getConnection(sourceId)).toMatchObject({ displayName: 'Renamed OD', clientId });

    const newClientId = '22222222-3333-4444-8555-666666666666';
    expect(
      await store.updateOneDriveConnection({
        sourceId,
        booksRoot: 'drive',
        booksSubfolder: 'Legacy',
        canWriteBooks: true,
        clientId: newClientId,
        displayName: 'Renamed OD',
      })
    ).toBe('redirecting');
    expect(startOneDriveLogin).toHaveBeenLastCalledWith(
      newClientId,
      expect.any(String),
      'account-one',
      true,
      'drive'
    );
    vi.mocked(finishOneDriveLogin).mockResolvedValueOnce({
      accountId: 'account-one',
      canReadDrive: true,
      canWriteBooks: true,
    });
    const replace = vi.fn();
    expect(await store.completeOAuthRedirectCallback(callback, replace)).toMatchObject({
      sourceId,
    });
    expect(store.getConnection(sourceId)).toMatchObject({
      clientId: newClientId,
      displayName: 'Renamed OD',
    });
  });

  it('leaves no enabled connection or Dropbox fallback on a failed Microsoft sign-in', async () => {
    const { store } = setup();
    await store.createPendingOneDriveAuth({ clientId, booksSubfolder: '' });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.mocked(finishOneDriveLogin).mockRejectedValueOnce(
      Object.assign(new Error('AADSTS50011: private provider context'), {
        errorCode: 'invalid_request',
      })
    );
    const replace = vi.fn();
    const outcome = await store.completeOAuthRedirectCallback(
      'https://reader.test/folio/?state=msal&error=invalid_request&session_state=session',
      replace
    );
    expect(outcome).toEqual({ handled: true, providerType: 'onedrive', error: 'AADSTS50011' });
    expect(replace).toHaveBeenCalledWith('/folio/#/library');
    expect(warn).toHaveBeenCalledExactlyOnceWith('[OneDrive] Microsoft callback failed', {
      stage: 'msal_callback',
      redirectUri: 'https://reader.test/folio/',
      microsoftCode: 'AADSTS50011',
      msalCode: 'invalid_request',
    });
    expect(store.listConnections()).toEqual([]);
  });

  it('returns to the library after Microsoft cancellation or a callback without a pending session', async () => {
    const { store } = setup();
    const replace = vi.fn();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    window.history.replaceState(null, '', '#/library');
    await store.createPendingOneDriveAuth({ clientId, booksSubfolder: '' });
    vi.mocked(finishOneDriveLogin).mockRejectedValueOnce(new Error('User cancelled sign-in'));

    const cancelled = 'https://reader.test/folio/?keep=yes#error=access_denied&state=msal';
    await expect(store.completeOAuthRedirectCallback(cancelled, replace)).resolves.toMatchObject({
      handled: true,
      error: 'login_failed',
    });
    expect(replace).toHaveBeenLastCalledWith('/folio/?keep=yes#/library');

    await expect(store.completeOAuthRedirectCallback(callback, replace)).resolves.toMatchObject({
      handled: true,
      error: 'login_failed',
    });
    expect(replace).toHaveBeenLastCalledWith('/nested/folio/?keep=yes#/library');
    expect(finishOneDriveLogin).toHaveBeenCalledTimes(1);
  });

  it('keeps app navigation chosen while Microsoft completes sign-in', async () => {
    const { store } = setup();
    window.history.replaceState(null, '', '#/library');
    await store.createPendingOneDriveAuth({ clientId, booksSubfolder: '' });
    window.history.replaceState(null, '', '/folio/?keep=yes#code=some-code&state=msal-state');
    vi.mocked(finishOneDriveLogin).mockImplementationOnce(async () => {
      expect(window.location.hash).toBe('');
      window.history.replaceState(null, '', '#/settings');
      const newURL = window.location.href;
      // MSAL can clear a new hash during its asynchronous initialization.
      window.history.replaceState(null, '', '/folio/?keep=yes');
      window.dispatchEvent(new HashChangeEvent('hashchange', { newURL }));
      return { accountId: 'account-one', canReadDrive: false, canWriteBooks: false };
    });

    await expect(store.completeOAuthRedirectCallback()).resolves.toMatchObject({
      handled: true,
      providerType: 'onedrive',
    });
    expect(window.location.hash).toBe('#/settings');
    expect(window.location.search).toBe('?keep=yes');
  });
});
