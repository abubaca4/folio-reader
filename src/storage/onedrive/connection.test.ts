import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ConnectionStore } from '../connectionStore';
import { clearOneDriveAccount, finishOneDriveLogin, getOneDriveToken, startOneDriveLogin } from './auth';

vi.mock('./auth', () => ({
  startOneDriveLogin: vi.fn(async () => {}),
  finishOneDriveLogin: vi.fn(async () => 'account-one'),
  getOneDriveToken: vi.fn(async () => 'graph-token'),
  clearOneDriveAccount: vi.fn(async () => {}),
}));

const clientId = '11111111-2222-4333-8444-555555555555';
const callback = 'https://reader.test/nested/folio/?keep=yes#code=some-code&state=msal-state&session_state=session';

function memoryStorage() {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); },
    removeItem: (key: string) => { values.delete(key); },
  };
}

function setup() {
  const options = { storage: memoryStorage(), sessionStorage: memoryStorage() };
  return { options, store: new ConnectionStore(options) };
}

beforeEach(() => vi.clearAllMocks());

describe('OneDrive connection registry', () => {
  it('hydrates a Microsoft fragment across reload, keeps sync opt-in, and binds auth to the selected account', async () => {
    const { store, options } = setup();
    await store.createPendingOneDriveAuth({ clientId, booksSubfolder: '/Книги//' });
    expect(startOneDriveLogin).toHaveBeenCalledWith(clientId, expect.stringMatching(/\/$/), undefined);
    expect(store.listConnections()).toEqual([]);

    const restarted = new ConnectionStore(options);
    const replace = vi.fn();
    const outcome = await restarted.completeOAuthRedirectCallback(callback, replace);
    expect(outcome).toMatchObject({ handled: true, providerType: 'onedrive', sourceId: expect.stringMatching(/^onedrive:/) });
    expect(replace).toHaveBeenCalledWith('/nested/folio/?keep=yes');
    expect(finishOneDriveLogin).toHaveBeenCalledWith(clientId, 'https://reader.test/nested/folio/', '#code=some-code&state=msal-state&session_state=session');
    const sourceId = outcome.sourceId!;
    expect(restarted.getConnection(sourceId)).toMatchObject({ accountId: 'account-one', booksSubfolder: 'Книги' });
    expect(restarted.getActiveSyncSourceId()).toBeNull();
    const bookSource = restarted.getBookSourceProvider(sourceId);
    expect(bookSource?.canWrite).toBe(false);
    expect(await bookSource?.isAuthenticated()).toBe(true);
    expect(getOneDriveToken).toHaveBeenCalledWith(clientId, expect.any(String), 'account-one');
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
    expect(startOneDriveLogin).toHaveBeenLastCalledWith(clientId, expect.any(String), 'account-one');
    vi.mocked(finishOneDriveLogin).mockResolvedValueOnce('other-account');
    expect(await store.completeOAuthRedirectCallback(callback, replace)).toMatchObject({ error: 'account_mismatch' });
    expect(store.getConnection(sourceId!)).toEqual(original);
    await store.completeOAuthRedirectCallback(callback, replace);
    expect(finishOneDriveLogin).toHaveBeenCalledTimes(2);
  });

  it('leaves no enabled connection or Dropbox fallback on a failed Microsoft sign-in', async () => {
    const { store } = setup();
    await store.createPendingOneDriveAuth({ clientId, booksSubfolder: '' });
    vi.mocked(finishOneDriveLogin).mockRejectedValueOnce(new Error('AADSTS50011: private provider context'));
    const replace = vi.fn();
    const outcome = await store.completeOAuthRedirectCallback('https://reader.test/folio/?state=msal&error=invalid_request&session_state=session', replace);
    expect(outcome).toEqual({ handled: true, providerType: 'onedrive', error: 'AADSTS50011' });
    expect(replace).toHaveBeenCalledWith('/folio/');
    expect(store.listConnections()).toEqual([]);
  });
});
