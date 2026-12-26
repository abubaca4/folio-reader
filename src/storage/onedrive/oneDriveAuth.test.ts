import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Configuration } from '@azure/msal-browser';
import { finishOneDriveLogin, getOneDriveToken, startOneDriveLogin } from './oneDriveAuth';

const msal = vi.hoisted(() => ({
  account: { homeAccountId: 'personal-account', username: 'test-user' },
  configure: vi.fn(),
  getAccount: vi.fn(),
  initialize: vi.fn(async () => {}),
  loginRedirect: vi.fn(async () => {}),
  handleRedirectPromise: vi.fn(),
  acquireTokenSilent: vi.fn(),
}));

vi.mock('@azure/msal-browser', () => ({
  BrowserCacheLocation: { LocalStorage: 'localStorage' },
  InteractionRequiredAuthError: class extends Error {},
  PublicClientApplication: class {
    getAccount = msal.getAccount;
    initialize = msal.initialize;
    loginRedirect = msal.loginRedirect;
    handleRedirectPromise = msal.handleRedirectPromise;
    acquireTokenSilent = msal.acquireTokenSilent;

    constructor(configuration: Configuration) {
      msal.configure(configuration);
    }
  },
}));

const clientId = '11111111-2222-4333-8444-555555555555';
const redirectUri = 'https://reader.test/folio/';
const read = 'https://graph.microsoft.com/Files.Read';
const write = 'https://graph.microsoft.com/Files.ReadWrite';
const appFolder = 'https://graph.microsoft.com/Files.ReadWrite.AppFolder';

beforeEach(() => {
  vi.clearAllMocks();
  msal.getAccount.mockReturnValue(msal.account);
});

describe('OneDrive MSAL', () => {
  it('handles the response at the registered SPA URL and lets Folio restore its route', async () => {
    const callbackUri = 'https://reader.test/folio/oauth/';
    const callback = '#code=test-code&state=test-state';
    msal.handleRedirectPromise.mockResolvedValueOnce({
      account: msal.account,
      accessToken: 'test-token',
      scopes: [appFolder],
    });

    await finishOneDriveLogin(clientId, callbackUri, callback);

    expect(msal.configure).toHaveBeenCalledExactlyOnceWith({
      auth: {
        clientId,
        authority: 'https://login.microsoftonline.com/consumers',
        redirectUri: callbackUri,
      },
      cache: { cacheLocation: 'localStorage', cacheRetentionDays: 30 },
      system: { allowPlatformBroker: false, enableLegacyPolling: true },
    });
    expect(msal.handleRedirectPromise).toHaveBeenCalledExactlyOnceWith({
      hash: callback,
      navigateToLoginRequestUrl: false,
    });
  });

  it('requests only the app-folder Graph scope on sign-in and renewal in app mode', async () => {
    await startOneDriveLogin(clientId, redirectUri, undefined, false, 'app');
    expect(msal.loginRedirect).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ scopes: [appFolder] })
    );
    msal.acquireTokenSilent.mockResolvedValueOnce({ accessToken: 'app-folder-token' });
    await getOneDriveToken(clientId, redirectUri, msal.account.homeAccountId, { booksRoot: 'app' });
    expect(msal.acquireTokenSilent).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ scopes: [appFolder] })
    );
  });

  it('requests write permission only on opt-in and retains access to the app folder', async () => {
    await startOneDriveLogin(clientId, redirectUri);
    expect(msal.loginRedirect).toHaveBeenLastCalledWith(
      expect.objectContaining({ scopes: [read, appFolder] })
    );
    await startOneDriveLogin(clientId, redirectUri, msal.account.homeAccountId, true);
    expect(msal.loginRedirect).toHaveBeenLastCalledWith(
      expect.objectContaining({
        scopes: [write, appFolder],
        loginHint: msal.account.username,
      })
    );
  });

  it('distinguishes app-folder permission alone from broad write consent', async () => {
    const result = { account: msal.account, accessToken: 'test-token' };
    msal.handleRedirectPromise.mockResolvedValueOnce({ ...result, scopes: [appFolder] });
    expect(await finishOneDriveLogin(clientId, redirectUri, '#callback')).toEqual({
      accountId: msal.account.homeAccountId,
      canReadDrive: false,
      canWriteBooks: false,
    });
    msal.handleRedirectPromise.mockResolvedValueOnce({
      ...result,
      scopes: ['Files.Read', 'Files.ReadWrite.AppFolder'],
    });
    expect(await finishOneDriveLogin(clientId, redirectUri, '#callback')).toMatchObject({
      canReadDrive: true,
      canWriteBooks: false,
    });
    msal.handleRedirectPromise.mockResolvedValueOnce({ ...result, scopes: [write, appFolder] });
    expect(await finishOneDriveLogin(clientId, redirectUri, '#callback')).toMatchObject({
      canWriteBooks: true,
    });
  });

  it('passes forced refresh to MSAL after a Graph 401', async () => {
    msal.acquireTokenSilent.mockResolvedValueOnce({ accessToken: 'renewed-token' });
    await expect(
      getOneDriveToken(clientId, redirectUri, msal.account.homeAccountId, {
        canWriteBooks: true,
        forceRefresh: true,
      })
    ).resolves.toBe('renewed-token');
    expect(msal.acquireTokenSilent).toHaveBeenCalledWith({
      account: msal.account,
      scopes: [write, appFolder],
      forceRefresh: true,
    });
  });
});
