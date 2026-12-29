import { getAppRouteHash } from '@/router/hashRouter';
import type { DropboxKeyValueStorage } from '../dropbox/DropboxProvider';
import type { DropboxConnectionAuth } from './dropboxAuth';
import type { OneDriveConnectionAuth } from './oneDriveAuth';
import { PENDING_OAUTH_STORAGE_KEY, PENDING_ONEDRIVE_KEY } from './pendingKeys';
import type { OAuthCallbackOutcome, PendingOAuthSession } from './types';

/**
 * Strips `code`, `state`, `error`, and `error_description` OAuth params while preserving path,
 * unrelated query params, and hash route (`#/settings`, `#/reader/...`).
 */
function buildCleanUrlWithoutOAuthParams(currentHref: string): string {
  const url = new URL(currentHref);
  url.searchParams.delete('code');
  url.searchParams.delete('state');
  url.searchParams.delete('error');
  url.searchParams.delete('error_description');
  const query = url.searchParams.toString();
  return `${url.pathname}${query ? `?${query}` : ''}${url.hash}`;
}

function hasCodeOrError(params: URLSearchParams): boolean {
  return params.has('code') || params.has('error');
}

function callbackBrowser(currentUrl?: string): Window | undefined {
  return !currentUrl && typeof window !== 'undefined' ? window : undefined;
}

function callbackReplacer(parsedUrl: URL, replaceUrlFn?: (url: string) => void) {
  return (hash: string) => {
    parsedUrl.hash = hash;
    const cleanUrl = buildCleanUrlWithoutOAuthParams(parsedUrl.href);
    if (replaceUrlFn) replaceUrlFn(cleanUrl);
    else if (typeof window !== 'undefined') window.history.replaceState(null, '', cleanUrl);
  };
}

interface CallbackRoute {
  url: URL;
  replace: (hash: string) => void;
  hash?: string;
}

async function completeMicrosoftRedirect(
  route: CallbackRoute,
  response: URLSearchParams,
  sessionStorage: DropboxKeyValueStorage,
  pending: string | null,
  oneDrive: OneDriveConnectionAuth,
  browser: Window | undefined
): Promise<OAuthCallbackOutcome> {
  // MSAL's parent window must read a silent iframe response itself.
  if (browser && browser.self !== browser.top) return { handled: false };
  route.url.searchParams.delete('session_state');
  const login = pending ? oneDrive.readPendingOneDriveLogin(pending) : null;
  const returnHash = route.hash ?? getAppRouteHash(login?.returnHash) ?? '#/library';
  if (!pending) {
    route.replace(returnHash);
    console.warn('[OneDrive] Microsoft callback rejected', { reason: 'missing_pending_session' });
    return { handled: true, providerType: 'onedrive', error: 'login_failed' };
  }

  sessionStorage.removeItem(PENDING_ONEDRIVE_KEY);
  // MSAL clears the hash while processing the response. Restore the route once it finishes.
  route.replace('');
  let latestRoute = returnHash;
  const rememberRoute = (event: HashChangeEvent) => {
    const hash = event.newURL ? new URL(event.newURL).hash : browser?.location.hash;
    latestRoute = getAppRouteHash(hash) ?? latestRoute;
  };
  browser?.addEventListener('hashchange', rememberRoute);
  try {
    return await oneDrive.completeOneDriveLogin(login, route.url, response);
  } finally {
    browser?.removeEventListener('hashchange', rememberRoute);
    if (!getAppRouteHash(browser?.location.hash)) route.replace(latestRoute);
  }
}

function completeDropboxRedirect(
  route: CallbackRoute,
  href: string,
  sessionStorage: DropboxKeyValueStorage,
  pending: PendingOAuthSession | null,
  dropbox: DropboxConnectionAuth
): Promise<OAuthCallbackOutcome> | OAuthCallbackOutcome {
  sessionStorage.removeItem(PENDING_OAUTH_STORAGE_KEY);
  const query = route.url.searchParams;
  const hasError = query.has('error');
  const callbackState = query.get('state');
  const matchesPending = pending?.state === callbackState || (hasError && callbackState === null);
  const returnHash = matchesPending ? pending?.returnHash : undefined;
  route.replace(route.hash ?? returnHash ?? '#/library');

  if (hasError) {
    const errCode = query.get('error') ?? 'oauth_error';
    const errDesc = query.get('error_description') ?? errCode;
    return { handled: true, sourceId: pending?.sourceId, error: errDesc };
  }

  return dropbox.completeLogin(href, pending);
}

/**
 * Complete an interactive OAuth callback and restore the app route on the same history entry.
 */
export async function completeOAuthRedirectCallback(
  sessionStorage: DropboxKeyValueStorage,
  dropbox: DropboxConnectionAuth,
  oneDrive: OneDriveConnectionAuth,
  currentUrl?: string,
  replaceUrlFn?: (cleanUrl: string) => void
): Promise<OAuthCallbackOutcome> {
  const href =
    currentUrl ?? (typeof window !== 'undefined' ? window.location.href : 'http://localhost/');
  const url = new URL(href);
  const fragment = new URLSearchParams(url.hash.slice(1));
  const pendingOneDrive = sessionStorage.getItem(PENDING_ONEDRIVE_KEY);
  const microsoftFragment = fragment.has('state') && hasCodeOrError(fragment);
  if (!microsoftFragment && !hasCodeOrError(url.searchParams)) return { handled: false };

  const pending = microsoftFragment ? null : dropbox.readPendingOAuth();
  const route = {
    url,
    hash: getAppRouteHash(url.hash),
    replace: callbackReplacer(url, replaceUrlFn),
  };
  if (microsoftFragment || (pendingOneDrive && !pending && url.searchParams.has('state'))) {
    const response = microsoftFragment ? fragment : url.searchParams;
    return completeMicrosoftRedirect(
      route,
      response,
      sessionStorage,
      pendingOneDrive,
      oneDrive,
      callbackBrowser(currentUrl)
    );
  }

  return completeDropboxRedirect(route, href, sessionStorage, pending, dropbox);
}
