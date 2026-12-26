import {
  BrowserCacheLocation,
  InteractionRequiredAuthError,
  PublicClientApplication,
} from '@azure/msal-browser';
import { CloudStorageError } from '../errors';
import { getOneDriveAuthErrorCodes, type OneDriveBooksRoot } from './config';

const GRAPH = 'https://graph.microsoft.com/';
const APP_FOLDER_SCOPE = `${GRAPH}Files.ReadWrite.AppFolder`;

function graphScopes(booksRoot: OneDriveBooksRoot, canWriteBooks: boolean): string[] {
  return booksRoot === 'app'
    ? [APP_FOLDER_SCOPE]
    : [`${GRAPH}${canWriteBooks ? 'Files.ReadWrite' : 'Files.Read'}`, APP_FOLDER_SCOPE];
}

function graphScopeNames(scopes: string[]): Set<string> {
  return new Set(
    scopes.map((scope) => scope.toLowerCase().replace(/^https:\/\/graph\.microsoft\.com\//, ''))
  );
}
const clients = new Map<string, Promise<PublicClientApplication>>();

function getClient(clientId: string, redirectUri: string): Promise<PublicClientApplication> {
  const key = `${clientId}:${redirectUri}`;
  const existing = clients.get(key);
  if (existing) return existing;
  const client = new PublicClientApplication({
    auth: {
      clientId,
      authority: 'https://login.microsoftonline.com/consumers',
      redirectUri,
    },
    cache: { cacheLocation: BrowserCacheLocation.LocalStorage, cacheRetentionDays: 30 },
    // Silent renewal uses the existing passive, same-origin SPA callback.
    system: { allowPlatformBroker: false, enableLegacyPolling: true },
  });
  const ready = client
    .initialize()
    .then(() => client)
    .catch((error: unknown) => {
      clients.delete(key);
      throw error;
    });
  clients.set(key, ready);
  return ready;
}

export async function startOneDriveLogin(
  clientId: string,
  redirectUri: string,
  accountId?: string,
  canWriteBooks = false,
  booksRoot: OneDriveBooksRoot = 'drive'
): Promise<void> {
  const client = await getClient(clientId, redirectUri);
  const account = accountId ? client.getAccount({ homeAccountId: accountId }) : null;
  await client.loginRedirect({
    scopes: graphScopes(booksRoot, canWriteBooks),
    loginHint: account?.username,
    prompt: account ? undefined : 'select_account',
  });
}

export async function finishOneDriveLogin(
  clientId: string,
  redirectUri: string,
  response: string
): Promise<{ accountId: string; canReadDrive: boolean; canWriteBooks: boolean }> {
  const client = await getClient(clientId, redirectUri);
  const result = await client.handleRedirectPromise({
    hash: response,
    navigateToLoginRequestUrl: false,
  });
  if (!result?.account?.homeAccountId || !result.accessToken) {
    throw Object.assign(new Error('Missing Microsoft account or access token'), {
      errorCode: 'incomplete_token_response',
    });
  }
  const scopes = graphScopeNames(result.scopes);
  const canWriteBooks = scopes.has('files.readwrite');
  return {
    accountId: result.account.homeAccountId,
    canReadDrive: canWriteBooks || scopes.has('files.read'),
    canWriteBooks,
  };
}

export async function getOneDriveToken(
  clientId: string,
  redirectUri: string,
  accountId: string,
  {
    canWriteBooks = false,
    forceRefresh = false,
    booksRoot = 'drive',
  }: {
    canWriteBooks?: boolean;
    forceRefresh?: boolean;
    booksRoot?: OneDriveBooksRoot;
  } = {}
): Promise<string> {
  try {
    const client = await getClient(clientId, redirectUri);
    const account = client.getAccount({ homeAccountId: accountId });
    if (!account) {
      console.warn('[OneDrive] Microsoft token unavailable', {
        reason: 'account_not_cached',
        redirectUri,
      });
      throw new CloudStorageError({ providerType: 'onedrive', code: 'AUTH_EXPIRED' });
    }
    const result = await client.acquireTokenSilent({
      account,
      scopes: graphScopes(booksRoot, canWriteBooks),
      forceRefresh,
    });
    if (!result.accessToken) {
      console.warn('[OneDrive] Microsoft token unavailable', {
        reason: 'empty_access_token',
        redirectUri,
        forceRefresh,
      });
      throw new CloudStorageError({ providerType: 'onedrive', code: 'AUTH_EXPIRED' });
    }
    return result.accessToken;
  } catch (error) {
    if (error instanceof CloudStorageError) throw error;
    const codes = getOneDriveAuthErrorCodes(error);
    console.warn('[OneDrive] Microsoft token acquisition failed', {
      redirectUri,
      forceRefresh,
      ...codes,
    });
    if (error instanceof InteractionRequiredAuthError) {
      throw new CloudStorageError({ providerType: 'onedrive', code: 'AUTH_EXPIRED' });
    }
    throw error;
  }
}

export async function clearOneDriveAccount(
  clientId: string,
  redirectUri: string,
  accountId: string
): Promise<void> {
  const client = await getClient(clientId, redirectUri);
  const account = client.getAccount({ homeAccountId: accountId });
  if (account) await client.clearCache({ account });
}
