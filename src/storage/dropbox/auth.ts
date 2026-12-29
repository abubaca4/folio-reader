import { type BrowserKeyValueStorage, resolveBrowserStorage } from '@/platform/browserStorage';
import { buildApiError, DropboxApiError, throwLoggedError } from './apiErrors';
import { DROPBOX_API_BASE, performFetch } from './api';

const DROPBOX_AUTH_URL = 'https://www.dropbox.com/oauth2/authorize';
const DROPBOX_TOKEN_URL = 'https://api.dropboxapi.com/oauth2/token';
const TOKEN_EXPIRY_SKEW_MS = 60_000;
const PKCE_TTL_MS = 15 * 60_000;

export const DEFAULT_DROPBOX_APP_KEY = (
  (import.meta as unknown as { env?: Record<string, string | undefined> }).env
    ?.VITE_DROPBOX_APP_KEY ?? ''
).trim();

export interface DropboxAuthTokens {
  accessToken: string;
  refreshToken?: string;
  /** UTC epoch ms when `accessToken` expires */
  expiresAt: number;
  accountId?: string;
}

export interface DropboxPkceTransaction {
  codeVerifier: string;
  state: string;
  redirectUri: string;
  createdAt: number;
}

export type DropboxKeyValueStorage = BrowserKeyValueStorage;

export interface DropboxProviderOptions {
  /** Unique source identifier for multi-account support (default: `'dropbox:default'`) */
  sourceId?: string;
  /** Human-readable label shown in the UI */
  displayName?: string;
  /** Optional public Dropbox App Key (falls back to `VITE_DROPBOX_APP_KEY`) */
  appKey?: string;
  /**
   * Optional subfolder prefix inside App Folder `/Apps/<AppName>/` for books (e.g. `'Books'`).
   * Leave empty (`''`) to browse directly at the App Folder root `/`.
   */
  booksSubfolder?: string;
  /** Folder under App Folder root `/` for sync files (default: `'.cloudreader'`) */
  syncFolder?: string;
  /** Optional fetch implementation override (for testing) */
  fetchFn?: typeof fetch;
  /** Optional storage override for persisted tokens (defaults to `localStorage`) */
  tokenStorage?: DropboxKeyValueStorage;
  /** Optional storage override for short-lived PKCE verifier/state (defaults to `sessionStorage` / `localStorage`) */
  pkceStorage?: DropboxKeyValueStorage;
  /** Optional redirect callback when interactive OAuth login is initiated */
  onAuthorizeRedirect?: (authorizeUrl: string) => void | Promise<void>;
  /** Optional callback invoked whenever tokens change or are cleared */
  onTokensChanged?: (tokens: DropboxAuthTokens | null) => void;
  /** Optional clock override (ms) */
  now?: () => number;
  /** Threshold above which `uploadFile` switches to chunked upload_session (default: 140 MB) */
  uploadSessionThresholdBytes?: number;
  /** Chunk size for upload_session requests (default: 8 MB) */
  uploadChunkSizeBytes?: number;
}

interface DropboxTokenResponse {
  access_token: string;
  expires_in?: number;
  refresh_token?: string;
  account_id?: string;
}

/**
 * Compute path-agnostic OAuth redirectUri dynamically at runtime (`new URL('./', href).href`
 * with search & hash stripped) so the exact same static bundle works under `/`, `/reader/`,
 * GitHub Pages `/<repo>/`, or a local NAS subpath without rebuilding.
 */
export function computeRuntimeRedirectUri(currentHref?: string): string {
  const baseHref =
    currentHref ?? (typeof window !== 'undefined' ? window.location.href : 'http://localhost/');
  const url = new URL('./', baseHref);
  url.search = '';
  url.hash = '';
  return url.href;
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]!);
  }
  const b64 = typeof btoa === 'function' ? btoa(binary) : Buffer.from(bytes).toString('base64');
  return b64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function randomUrlSafeString(byteLength = 32): string {
  const bytes = new Uint8Array(byteLength);
  if (!globalThis.crypto?.getRandomValues) {
    throw new Error('Web Crypto getRandomValues is required for OAuth PKCE');
  }
  globalThis.crypto.getRandomValues(bytes);
  return toBase64Url(bytes);
}

export async function generatePkceChallenge(verifier: string): Promise<string> {
  if (!globalThis.crypto?.subtle) {
    throw new Error('Web Crypto subtle.digest is required for OAuth PKCE S256');
  }
  const encoded = new TextEncoder().encode(verifier);
  const digest = await globalThis.crypto.subtle.digest('SHA-256', encoded);
  return toBase64Url(new Uint8Array(digest));
}

export class DropboxAuth {
  private appKey: string;

  constructor(
    private readonly sourceId: string,
    private readonly fetchFn: typeof fetch,
    options: DropboxProviderOptions
  ) {
    this.appKey = (options.appKey ?? DEFAULT_DROPBOX_APP_KEY).trim();
    this.tokenStorage = options.tokenStorage ?? resolveBrowserStorage('local');
    this.pkceStorage = options.pkceStorage ?? resolveBrowserStorage('session');
    this.onAuthorizeRedirect = options.onAuthorizeRedirect;
    this.onTokensChanged = options.onTokensChanged;
    this.now = options.now ?? (() => Date.now());
  }

  private readonly tokenStorage: DropboxKeyValueStorage;
  private readonly pkceStorage: DropboxKeyValueStorage;
  private readonly onAuthorizeRedirect?: (authorizeUrl: string) => void | Promise<void>;
  private readonly onTokensChanged?: (tokens: DropboxAuthTokens | null) => void;
  private readonly now: () => number;
  private cachedTokens: DropboxAuthTokens | null | undefined = undefined;
  private refreshPromise: Promise<DropboxAuthTokens> | null = null;
  private get tokenStorageKey(): string {
    return `folio-reader:dropbox:tokens:${this.sourceId}`;
  }

  private get pkceStorageKey(): string {
    return `folio-reader:dropbox:pkce:${this.sourceId}`;
  }

  getAppKey(): string {
    return this.appKey;
  }

  setAppKey(appKey: string): void {
    this.appKey = appKey.trim();
  }

  getAccountLabel(): string | undefined {
    return this.readTokens()?.accountId?.trim() || undefined;
  }

  private requireAppKey(): string {
    if (!this.appKey) {
      throw new Error(
        'Dropbox App Key is missing. Configure VITE_DROPBOX_APP_KEY or set an App Key in Settings.'
      );
    }
    return this.appKey;
  }

  private readTokens(): DropboxAuthTokens | null {
    if (this.cachedTokens !== undefined) {
      return this.cachedTokens;
    }
    try {
      const raw = this.tokenStorage.getItem(this.tokenStorageKey);
      if (!raw) {
        this.cachedTokens = null;
        return null;
      }
      const parsed = JSON.parse(raw) as Partial<DropboxAuthTokens>;
      if (!parsed || typeof parsed.accessToken !== 'string' || !parsed.accessToken) {
        this.cachedTokens = null;
        return null;
      }
      const normalized: DropboxAuthTokens = {
        accessToken: parsed.accessToken,
        refreshToken: typeof parsed.refreshToken === 'string' ? parsed.refreshToken : undefined,
        expiresAt: typeof parsed.expiresAt === 'number' ? parsed.expiresAt : 0,
        accountId: typeof parsed.accountId === 'string' ? parsed.accountId : undefined,
      };
      this.cachedTokens = normalized;
      return normalized;
    } catch {
      this.cachedTokens = null;
      return null;
    }
  }

  private writeTokens(tokens: DropboxAuthTokens | null): void {
    this.cachedTokens = tokens;
    if (!tokens) {
      this.tokenStorage.removeItem(this.tokenStorageKey);
    } else {
      this.tokenStorage.setItem(this.tokenStorageKey, JSON.stringify(tokens));
    }
    this.onTokensChanged?.(tokens);
  }

  private readPendingPkce(): DropboxPkceTransaction | null {
    try {
      const raw = this.pkceStorage.getItem(this.pkceStorageKey);
      if (!raw) return null;
      const parsed = JSON.parse(raw) as Partial<DropboxPkceTransaction>;
      if (
        !parsed ||
        typeof parsed.codeVerifier !== 'string' ||
        typeof parsed.state !== 'string' ||
        typeof parsed.redirectUri !== 'string'
      ) {
        return null;
      }
      if (typeof parsed.createdAt === 'number' && this.now() - parsed.createdAt > PKCE_TTL_MS) {
        this.pkceStorage.removeItem(this.pkceStorageKey);
        return null;
      }
      return {
        codeVerifier: parsed.codeVerifier,
        state: parsed.state,
        redirectUri: parsed.redirectUri,
        createdAt: parsed.createdAt ?? this.now(),
      };
    } catch {
      return null;
    }
  }

  private writePendingPkce(tx: DropboxPkceTransaction | null): void {
    if (!tx) {
      this.pkceStorage.removeItem(this.pkceStorageKey);
      return;
    }
    this.pkceStorage.setItem(this.pkceStorageKey, JSON.stringify(tx));
  }

  async isAuthenticated(): Promise<boolean> {
    const tokens = this.readTokens();
    if (!tokens) return false;
    if (tokens.refreshToken) return true;
    return tokens.expiresAt > this.now() + TOKEN_EXPIRY_SKEW_MS;
  }

  /**
   * Build the OAuth 2.0 PKCE authorization URL and persist verifier/state locally
   * so the redirect callback can exchange the authorization code without a client_secret.
   */
  async createAuthorizationRequest(redirectUri = computeRuntimeRedirectUri()): Promise<{
    url: string;
    state: string;
    redirectUri: string;
  }> {
    const appKey = this.requireAppKey();
    const codeVerifier = randomUrlSafeString(48);
    const codeChallenge = await generatePkceChallenge(codeVerifier);
    const state = randomUrlSafeString(24);

    this.writePendingPkce({
      codeVerifier,
      state,
      redirectUri,
      createdAt: this.now(),
    });

    const params = new URLSearchParams({
      client_id: appKey,
      response_type: 'code',
      token_access_type: 'offline',
      code_challenge_method: 'S256',
      code_challenge: codeChallenge,
      redirect_uri: redirectUri,
      state,
    });

    return {
      url: `${DROPBOX_AUTH_URL}?${params.toString()}`,
      state,
      redirectUri,
    };
  }

  async authenticate(): Promise<void> {
    const tokens = this.readTokens();
    if (tokens) {
      if (tokens.expiresAt > this.now() + TOKEN_EXPIRY_SKEW_MS) {
        return;
      }
      if (tokens.refreshToken) {
        await this.refreshAccessToken();
        return;
      }
    }

    const { url } = await this.createAuthorizationRequest();
    if (this.onAuthorizeRedirect) {
      await this.onAuthorizeRedirect(url);
      return;
    }
    if (typeof window !== 'undefined' && typeof window.location?.assign === 'function') {
      window.location.assign(url);
      return;
    }
    throw new Error(
      'Dropbox interactive OAuth redirect requires a browser window or onAuthorizeRedirect'
    );
  }

  /**
   * Handle the OAuth redirect callback URL (`?code=...&state=...`), exchange code for tokens
   * using PKCE `code_verifier` (zero `client_secret`), and store tokens locally.
   */
  async handleOAuthCallback(callbackUrl: string): Promise<DropboxAuthTokens> {
    const tokens = await this.exchangeOAuthCode(callbackUrl);
    this.saveOAuthTokens(tokens);
    return tokens;
  }

  /** Keeps the result separate from saved credentials until the account is resolved. */
  async exchangeOAuthCode(callbackUrl: string): Promise<DropboxAuthTokens & { accountId: string }> {
    const appKey = this.requireAppKey();
    const parsedUrl = new URL(callbackUrl);
    const errorCode = parsedUrl.searchParams.get('error');
    if (errorCode) {
      const desc = parsedUrl.searchParams.get('error_description') ?? errorCode;
      this.writePendingPkce(null);
      throw new DropboxApiError(
        `Dropbox OAuth failed: ${desc}`,
        400,
        errorCode,
        'AUTH_EXPIRED',
        desc
      );
    }

    const code = parsedUrl.searchParams.get('code');
    const state = parsedUrl.searchParams.get('state');
    if (!code || !state) {
      throw new DropboxApiError(
        'Dropbox OAuth callback missing code or state',
        400,
        undefined,
        'AUTH_EXPIRED'
      );
    }

    const pending = this.readPendingPkce();
    if (!pending || pending.state !== state) {
      throw new DropboxApiError(
        'Dropbox OAuth state mismatch or expired PKCE session',
        400,
        undefined,
        'AUTH_EXPIRED'
      );
    }

    const body = new URLSearchParams({
      code,
      grant_type: 'authorization_code',
      client_id: appKey,
      code_verifier: pending.codeVerifier,
      redirect_uri: pending.redirectUri,
    });

    const response = await performFetch(this.fetchFn, DROPBOX_TOKEN_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: body.toString(),
    });

    if (!response.ok) {
      const err = await buildApiError(
        response,
        'Dropbox OAuth code exchange failed',
        'AUTH_EXPIRED'
      );
      throwLoggedError(err, 'OAuth code exchange');
    }

    const data = (await response.json()) as DropboxTokenResponse;
    this.writePendingPkce(null);

    const expiresInSec = typeof data.expires_in === 'number' ? data.expires_in : 14_400;
    const accountId = data.account_id?.trim();
    if (!accountId) {
      throw new DropboxApiError(
        'Dropbox OAuth response has no account ID',
        400,
        undefined,
        'AUTH_EXPIRED'
      );
    }
    return {
      accessToken: data.access_token,
      refreshToken: data.refresh_token,
      expiresAt: this.now() + expiresInSec * 1000,
      accountId,
    };
  }

  saveOAuthTokens(tokens: DropboxAuthTokens & { accountId: string }): void {
    const existingAccount = this.getAccountLabel();
    if (existingAccount && existingAccount !== tokens.accountId) {
      throw new Error('account_mismatch');
    }
    this.writeTokens(tokens);
  }

  async refreshAccessToken(): Promise<DropboxAuthTokens> {
    if (this.refreshPromise) {
      return this.refreshPromise;
    }

    this.refreshPromise = (async () => {
      const appKey = this.requireAppKey();
      const current = this.readTokens();
      if (!current?.refreshToken) {
        throw new DropboxApiError(
          'Dropbox refresh token is not available',
          401,
          undefined,
          'AUTH_EXPIRED'
        );
      }

      const body = new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: current.refreshToken,
        client_id: appKey,
      });

      const response = await performFetch(this.fetchFn, DROPBOX_TOKEN_URL, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: body.toString(),
      });

      if (!response.ok) {
        const err = await buildApiError(
          response,
          'Dropbox access token refresh failed',
          response.status === 400 ? 'AUTH_EXPIRED' : undefined
        );
        if (response.status === 400 || response.status === 401) {
          this.writeTokens(null);
        }
        throwLoggedError(err, 'Token refresh');
      }

      const data = (await response.json()) as DropboxTokenResponse;
      if (current.accountId && data.account_id && current.accountId !== data.account_id) {
        throw new DropboxApiError(
          'Dropbox token refresh changed accounts',
          401,
          undefined,
          'AUTH_EXPIRED'
        );
      }
      const expiresInSec = typeof data.expires_in === 'number' ? data.expires_in : 14_400;
      const updated: DropboxAuthTokens = {
        ...current,
        accessToken: data.access_token,
        refreshToken: data.refresh_token ?? current.refreshToken,
        expiresAt: this.now() + expiresInSec * 1000,
        accountId: data.account_id ?? current.accountId,
      };
      this.writeTokens(updated);
      return updated;
    })();

    try {
      return await this.refreshPromise;
    } finally {
      this.refreshPromise = null;
    }
  }

  async logout(clearCaches: () => void): Promise<void> {
    const tokens = this.readTokens();
    this.writePendingPkce(null);
    clearCaches();
    if (tokens?.accessToken) {
      try {
        await this.fetchFn(`${DROPBOX_API_BASE}/auth/token/revoke`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${tokens.accessToken}`,
          },
        });
      } catch {
        // Best-effort token revocation; always clear local credentials.
      }
    }
    this.writeTokens(null);
  }

  private async ensureValidAccessToken(): Promise<string> {
    const tokens = this.readTokens();
    if (!tokens) {
      throw new DropboxApiError(
        'Dropbox account is not authenticated',
        401,
        undefined,
        'AUTH_EXPIRED'
      );
    }
    if (tokens.expiresAt <= this.now() + TOKEN_EXPIRY_SKEW_MS) {
      if (!tokens.refreshToken) {
        throw new DropboxApiError(
          'Dropbox access token expired and no refresh token exists',
          401,
          undefined,
          'AUTH_EXPIRED'
        );
      }
      const refreshed = await this.refreshAccessToken();
      return refreshed.accessToken;
    }
    return tokens.accessToken;
  }

  async authorizedFetch(execute: (accessToken: string) => Promise<Response>): Promise<Response> {
    const token = await this.ensureValidAccessToken();
    const response = await execute(token);
    if (response.status === 401 && this.readTokens()?.refreshToken) {
      const refreshed = await this.refreshAccessToken();
      return execute(refreshed.accessToken);
    }
    return response;
  }
}
