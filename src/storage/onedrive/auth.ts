import { BrowserCacheLocation, InteractionRequiredAuthError, PublicClientApplication } from '@azure/msal-browser';
import { CloudStorageError } from '../errors';

const SCOPES = ['https://graph.microsoft.com/Files.Read', 'https://graph.microsoft.com/Files.ReadWrite.AppFolder'];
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
      navigateToLoginRequestUrl: false,
    },
    cache: { cacheLocation: BrowserCacheLocation.LocalStorage },
  });
  const ready = client.initialize().then(() => client).catch((error: unknown) => {
    clients.delete(key);
    throw error;
  });
  clients.set(key, ready);
  return ready;
}

export async function startOneDriveLogin(clientId: string, redirectUri: string, accountId?: string): Promise<void> {
  const client = await getClient(clientId, redirectUri);
  const account = accountId ? client.getAccount({ homeAccountId: accountId }) : null;
  await client.loginRedirect({ scopes: SCOPES, loginHint: account?.username, prompt: account ? undefined : 'select_account' });
}

export async function finishOneDriveLogin(clientId: string, redirectUri: string, response: string): Promise<string> {
  const client = await getClient(clientId, redirectUri);
  const result = await client.handleRedirectPromise(response);
  if (!result?.account?.homeAccountId) throw new Error('Missing Microsoft sign-in account');
  return result.account.homeAccountId;
}

export async function getOneDriveToken(clientId: string, redirectUri: string, accountId: string): Promise<string> {
  const client = await getClient(clientId, redirectUri);
  const account = client.getAccount({ homeAccountId: accountId });
  if (!account) throw new CloudStorageError({ providerType: 'onedrive', code: 'AUTH_EXPIRED' });
  try {
    return (await client.acquireTokenSilent({ account, scopes: SCOPES })).accessToken;
  } catch (error) {
    if (error instanceof InteractionRequiredAuthError) {
      throw new CloudStorageError({ providerType: 'onedrive', code: 'AUTH_EXPIRED' });
    }
    throw error;
  }
}

export async function clearOneDriveAccount(clientId: string, redirectUri: string, accountId: string): Promise<void> {
  const client = await getClient(clientId, redirectUri);
  const account = client.getAccount({ homeAccountId: accountId });
  if (account) await client.clearCache({ account });
}
