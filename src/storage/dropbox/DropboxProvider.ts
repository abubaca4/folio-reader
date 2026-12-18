import { type CloudErrorCode, CloudStorageError } from '@/storage/errors';
import {
  type BookSourceProvider,
  type CatalogSourceIdentity,
  type CloudFileEntry,
  formatHttpRangeHeader,
  formatSourceUri,
  isSupportedCloudBookFileName,
  joinRelativePosixPath,
  normalizeRelativePosixPath,
  parseContentRangeHeader,
  type RangeDownloadOptions,
  type RangeDownloadResponse,
  type SyncFileMeta,
  type SyncProvider,
  validateCloudEntryName,
} from '@/storage/providers';

const DROPBOX_AUTH_URL = 'https://www.dropbox.com/oauth2/authorize';
const DROPBOX_TOKEN_URL = 'https://api.dropboxapi.com/oauth2/token';
const DROPBOX_API_BASE = 'https://api.dropboxapi.com/2';
const DROPBOX_CONTENT_BASE = 'https://content.dropboxapi.com/2';

const DEFAULT_SYNC_DIR = '.cloudreader';
const TOKEN_EXPIRY_SKEW_MS = 60_000;
const PKCE_TTL_MS = 15 * 60_000;
const DEFAULT_DROPBOX_SIMPLE_UPLOAD_LIMIT_BYTES = 140 * 1024 * 1024;
const DEFAULT_DROPBOX_SESSION_CHUNK_BYTES = 8 * 1024 * 1024;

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

export interface DropboxKeyValueStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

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

export class DropboxApiError extends CloudStorageError {
  readonly summary?: string;

  constructor(
    message: string,
    status: number,
    summary?: string,
    code: CloudErrorCode = 'UNKNOWN',
    rawDetail?: string
  ) {
    super({
      code,
      providerType: 'dropbox',
      status,
      rawDetail: rawDetail ?? summary,
      message,
    });
    this.name = 'DropboxApiError';
    this.summary = summary;
  }
}

function collectDropboxErrorTags(value: unknown, out: string[] = []): string[] {
  if (!value || typeof value !== 'object') return out;
  if (Array.isArray(value)) {
    for (const item of value) collectDropboxErrorTags(item, out);
    return out;
  }
  const obj = value as Record<string, unknown>;
  if (typeof obj['.tag'] === 'string') {
    out.push(obj['.tag'].toLowerCase());
  }
  for (const val of Object.values(obj)) {
    if (val && typeof val === 'object') {
      collectDropboxErrorTags(val, out);
    }
  }
  return out;
}

export function mapDropboxErrorCode(
  status: number,
  summary?: string,
  tags: readonly string[] = []
): CloudErrorCode {
  const hay = `${(summary ?? '').toLowerCase()} ${tags.join(' ')}`;

  if (
    hay.includes('invalid_access_token') ||
    hay.includes('expired_access_token') ||
    hay.includes('user_suspended') ||
    hay.includes('invalid_grant')
  ) {
    return 'AUTH_EXPIRED';
  }
  if (hay.includes('missing_scope') || hay.includes('no_write_permission')) {
    return 'MISSING_PERMISSIONS';
  }
  if (hay.includes('insufficient_space')) {
    return 'INSUFFICIENT_SPACE';
  }
  if (hay.includes('too_many_requests') || hay.includes('too_many_write_operations')) {
    return 'RATE_LIMITED';
  }
  if (hay.includes('payload_too_large')) {
    return 'PAYLOAD_TOO_LARGE';
  }
  if (hay.includes('restricted_content')) {
    return 'RESTRICTED_CONTENT';
  }
  if (hay.includes('malformed_path') || hay.includes('disallowed_name')) {
    return 'INVALID_PATH';
  }
  if (hay.includes('not_file')) {
    return 'NOT_FILE';
  }
  if (hay.includes('not_folder')) {
    return 'NOT_FOLDER';
  }
  if (hay.includes('not_found')) {
    return 'NOT_FOUND';
  }
  if (hay.includes('conflict')) {
    return 'CONFLICT';
  }

  if (status === 401) return 'AUTH_EXPIRED';
  if (status === 403) return 'MISSING_PERMISSIONS';
  if (status === 404) return 'NOT_FOUND';
  if (status === 409) return 'CONFLICT';
  if (status === 413) return 'PAYLOAD_TOO_LARGE';
  if (status === 429) return 'RATE_LIMITED';
  if (status >= 500 && status <= 599) return 'SERVER_ERROR';
  if (status === 0) return 'NETWORK_ERROR';
  return 'UNKNOWN';
}

interface DropboxMetadataItem {
  '.tag': 'file' | 'folder' | 'deleted' | string;
  id?: string;
  name: string;
  path_lower?: string;
  path_display?: string;
  size?: number;
  rev?: string;
  content_hash?: string;
  server_modified?: string;
  client_modified?: string;
}

interface DropboxListFolderResponse {
  entries: DropboxMetadataItem[];
  cursor: string;
  has_more: boolean;
}

interface DropboxSearchMatchV2 {
  metadata?: {
    '.tag'?: string;
    metadata?: DropboxMetadataItem;
  };
}

interface DropboxSearchV2Response {
  matches: DropboxSearchMatchV2[];
  has_more: boolean;
  cursor?: string;
}

interface DropboxTokenResponse {
  access_token: string;
  expires_in?: number;
  refresh_token?: string;
  account_id?: string;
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

function getDefaultStorage(kind: 'local' | 'session'): DropboxKeyValueStorage {
  try {
    const candidate = kind === 'session' ? globalThis.sessionStorage : globalThis.localStorage;
    if (
      candidate &&
      typeof candidate.getItem === 'function' &&
      typeof candidate.setItem === 'function'
    ) {
      return candidate;
    }
  } catch {
    // Fall through to localStorage / memory fallback.
  }
  if (kind === 'session') {
    return getDefaultStorage('local');
  }
  return createMemoryStorage();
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

/**
 * Encode `Dropbox-API-Arg` header value escaping non-ASCII code points (`> \u007e`)
 * because HTTP headers must remain 7-bit/ISO-8859-1 safe for Cyrillic/Unicode paths.
 */
export function encodeDropboxApiArg(arg: Record<string, unknown>): string {
  return JSON.stringify(arg).replace(/[\u007f-\uffff]/g, (ch) => {
    return `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`;
  });
}

function isNotFoundSummary(summary?: string): boolean {
  if (!summary) return false;
  return summary.includes('path/not_found') || summary.includes('path_lookup/not_found');
}

function parseDropboxTimestamp(item: DropboxMetadataItem): number {
  const raw = item.server_modified ?? item.client_modified;
  if (!raw) return 0;
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : 0;
}

function readStreamFallbackFromResponse(response: Response): ReadableStream<Uint8Array> {
  if (response.body) {
    return response.body;
  }
  return new ReadableStream<Uint8Array>({
    async start(controller) {
      try {
        const bytes = new Uint8Array(await response.arrayBuffer());
        if (bytes.byteLength > 0) {
          controller.enqueue(bytes);
        }
        controller.close();
      } catch (err) {
        controller.error(err);
      }
    },
  });
}

/**
 * Dropbox adapter implementing both `BookSourceProvider` (App Folder + optional subfolder prefix)
 * and `SyncProvider` (`/.cloudreader/` metadata & progress store) with pure client-side PKCE OAuth.
 */
export class DropboxProvider implements BookSourceProvider, SyncProvider {
  readonly sourceId: string;
  readonly providerType = 'dropbox' as const;
  readonly displayName: string;
  readonly canWrite = true as const;

  private appKey: string;
  private booksSubfolder: string;
  private syncFolder: string;
  private readonly fetchFn: typeof fetch;
  private readonly tokenStorage: DropboxKeyValueStorage;
  private readonly pkceStorage: DropboxKeyValueStorage;
  private readonly onAuthorizeRedirect?: (authorizeUrl: string) => void | Promise<void>;
  private readonly onTokensChanged?: (tokens: DropboxAuthTokens | null) => void;
  private readonly now: () => number;
  private readonly uploadSessionThresholdBytes: number;
  private readonly uploadChunkSizeBytes: number;

  private cachedTokens: DropboxAuthTokens | null | undefined = undefined;
  private refreshPromise: Promise<DropboxAuthTokens> | null = null;
  private readonly ensuredFolders = new Set<string>();
  private cloudConfigChecked = false;
  private cachedCloudConfigBytes: Uint8Array | null = null;

  constructor(options: DropboxProviderOptions = {}) {
    this.sourceId = options.sourceId?.trim() || 'dropbox:default';
    this.displayName = options.displayName?.trim() || 'Dropbox';
    this.appKey = (options.appKey ?? DEFAULT_DROPBOX_APP_KEY).trim();
    this.booksSubfolder = normalizeRelativePosixPath(options.booksSubfolder ?? '');
    this.syncFolder =
      normalizeRelativePosixPath(options.syncFolder ?? DEFAULT_SYNC_DIR) || DEFAULT_SYNC_DIR;
    this.fetchFn = options.fetchFn ?? ((...args) => globalThis.fetch(...args));
    this.tokenStorage = options.tokenStorage ?? getDefaultStorage('local');
    this.pkceStorage = options.pkceStorage ?? getDefaultStorage('session');
    this.onAuthorizeRedirect = options.onAuthorizeRedirect;
    this.onTokensChanged = options.onTokensChanged;
    this.now = options.now ?? (() => Date.now());
    this.uploadSessionThresholdBytes =
      options.uploadSessionThresholdBytes ?? DEFAULT_DROPBOX_SIMPLE_UPLOAD_LIMIT_BYTES;
    this.uploadChunkSizeBytes = options.uploadChunkSizeBytes ?? DEFAULT_DROPBOX_SESSION_CHUNK_BYTES;
  }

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

  getBooksSubfolder(): string {
    return this.booksSubfolder;
  }

  setBooksSubfolder(subfolder: string): void {
    const next = normalizeRelativePosixPath(subfolder);
    if (next !== this.booksSubfolder) {
      this.booksSubfolder = next;
      this.ensuredFolders.clear();
    }
  }

  getAccountLabel(): string | undefined {
    return this.readTokens()?.accountId?.trim() || undefined;
  }

  getCatalogSourceIdentity(): CatalogSourceIdentity {
    return {
      providerType: this.providerType,
      accountIdOrUrl: this.getAccountLabel() ?? this.sourceId,
      booksSubfolder: this.booksSubfolder,
    };
  }

  formatSourceUri(relativePath: string): string {
    return formatSourceUri({
      accountLabel: this.getAccountLabel(),
      providerType: this.providerType,
      relativePath,
    });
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

    const response = await this.performFetch(DROPBOX_TOKEN_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: body.toString(),
    });

    if (!response.ok) {
      const err = await this.buildApiError(
        response,
        'Dropbox OAuth code exchange failed',
        'AUTH_EXPIRED'
      );
      this.throwLoggedError(err, 'OAuth code exchange');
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

      const response = await this.performFetch(DROPBOX_TOKEN_URL, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: body.toString(),
      });

      if (!response.ok) {
        const err = await this.buildApiError(
          response,
          'Dropbox access token refresh failed',
          response.status === 400 ? 'AUTH_EXPIRED' : undefined
        );
        if (response.status === 400 || response.status === 401) {
          this.writeTokens(null);
        }
        this.throwLoggedError(err, 'Token refresh');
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

  async logout(): Promise<void> {
    const tokens = this.readTokens();
    this.writePendingPkce(null);
    this.ensuredFolders.clear();
    this.cloudConfigChecked = false;
    this.cachedCloudConfigBytes = null;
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

  private toBooksApiPath(relativePath: string): string {
    const norm = normalizeRelativePosixPath(relativePath);
    const combined = this.booksSubfolder
      ? norm
        ? `${this.booksSubfolder}/${norm}`
        : this.booksSubfolder
      : norm;
    // Dropbox API root is empty string `""`; non-root paths must begin with `/`.
    return combined ? `/${combined}` : '';
  }

  private fromBooksApiPath(fullDisplayOrLower: string): string {
    const normalizedFull = normalizeRelativePosixPath(fullDisplayOrLower);
    if (!this.booksSubfolder) return normalizedFull;
    const lowerPrefix = `${this.booksSubfolder.toLowerCase()}/`;
    if (normalizedFull.toLowerCase().startsWith(lowerPrefix)) {
      return normalizedFull.slice(lowerPrefix.length);
    }
    if (normalizedFull.toLowerCase() === this.booksSubfolder.toLowerCase()) {
      return '';
    }
    return normalizedFull;
  }

  private toSyncApiPath(relativePath: string): string {
    const norm = normalizeRelativePosixPath(relativePath);
    if (!norm) {
      throw new Error('Sync relativePath must be non-empty');
    }
    return `/${this.syncFolder}/${norm}`.replace(/\/+/g, '/');
  }

  private mapMetadataToCloudEntry(item: DropboxMetadataItem): CloudFileEntry {
    const isFolder = item['.tag'] === 'folder';
    const rawPath = item.path_display ?? item.path_lower ?? item.name;
    return {
      id: item.id ?? rawPath,
      name: item.name,
      relativePath: this.fromBooksApiPath(rawPath),
      isFolder,
      size: isFolder ? 0 : (item.size ?? 0),
      mtime: parseDropboxTimestamp(item),
      eTag: item.rev,
      providerHash: !isFolder ? item.content_hash : undefined,
    };
  }

  private async performFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    try {
      return await this.fetchFn(input, init);
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') {
        throw err;
      }
      const raw = err instanceof Error ? err.message : String(err);
      console.warn('[DropboxProvider] Network request failed:', err);
      throw new DropboxApiError(
        'Dropbox network request failed',
        0,
        undefined,
        'NETWORK_ERROR',
        raw
      );
    }
  }

  private async buildApiError(
    response: Response,
    fallbackMessage: string,
    defaultCode?: CloudErrorCode
  ): Promise<DropboxApiError> {
    let summary: string | undefined;
    let rawText: string | undefined;
    let tags: string[] = [];
    try {
      const text = await response.text();
      if (text) {
        rawText = text;
        try {
          const json = JSON.parse(text) as Record<string, unknown>;
          summary =
            (typeof json.error_summary === 'string' ? json.error_summary : undefined) ??
            (typeof json.error_description === 'string' ? json.error_description : undefined) ??
            (typeof json.error === 'string' ? json.error : undefined);
          tags = collectDropboxErrorTags(json);
          if (!summary) {
            summary = text;
          }
        } catch {
          summary = text;
        }
      }
    } catch {
      // Ignore body read failures.
    }
    const mapped = mapDropboxErrorCode(response.status, summary, tags);
    const code = mapped === 'UNKNOWN' && defaultCode ? defaultCode : mapped;
    const rawDetail = rawText || summary || `HTTP ${response.status}`;
    const msg = summary
      ? `${fallbackMessage}: ${summary}`
      : `${fallbackMessage} (${response.status})`;
    return new DropboxApiError(msg, response.status, summary, code, rawDetail);
  }

  private throwLoggedError(err: DropboxApiError, context: string): never {
    console.error(`[DropboxProvider] ${context}:`, {
      code: err.code,
      status: err.status,
      rawDetail: err.rawDetail ?? err.summary,
    });
    throw err;
  }

  private async authorizedFetch(
    execute: (accessToken: string) => Promise<Response>
  ): Promise<Response> {
    const token = await this.ensureValidAccessToken();
    const response = await execute(token);
    if (response.status === 401 && this.readTokens()?.refreshToken) {
      const refreshed = await this.refreshAccessToken();
      return execute(refreshed.accessToken);
    }
    return response;
  }

  private async apiRpc<T>(endpoint: string, payload: Record<string, unknown>): Promise<T> {
    const response = await this.authorizedFetch((token) =>
      this.performFetch(`${DROPBOX_API_BASE}${endpoint}`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(payload),
      })
    );

    if (!response.ok) {
      const err = await this.buildApiError(response, `Dropbox API ${endpoint} failed`);
      this.throwLoggedError(err, endpoint);
    }
    return (await response.json()) as T;
  }

  private async apiRpcNoThrow<T>(
    endpoint: string,
    payload: Record<string, unknown>
  ): Promise<{ ok: true; data: T } | { ok: false; err: DropboxApiError }> {
    const response = await this.authorizedFetch((token) =>
      this.performFetch(`${DROPBOX_API_BASE}${endpoint}`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(payload),
      })
    );

    if (!response.ok) {
      const err = await this.buildApiError(response, `Dropbox API ${endpoint} failed`);
      return { ok: false, err };
    }
    return { ok: true, data: (await response.json()) as T };
  }

  private async collectListFolderEntries(
    apiPath: string
  ): Promise<{ ok: true; entries: DropboxMetadataItem[] } | { ok: false; err: DropboxApiError }> {
    const items: DropboxMetadataItem[] = [];
    const firstRes = await this.apiRpcNoThrow<DropboxListFolderResponse>('/files/list_folder', {
      path: apiPath,
      recursive: false,
      include_deleted: false,
    });
    if (!firstRes.ok) {
      return firstRes;
    }

    let page = firstRes.data;
    items.push(...page.entries);

    while (page.has_more) {
      page = await this.apiRpc<DropboxListFolderResponse>('/files/list_folder/continue', {
        cursor: page.cursor,
      });
      items.push(...page.entries);
    }

    return { ok: true, entries: items };
  }

  // -------------------- BookSourceProvider --------------------

  async ensureFolderExists(apiFolderPath: string): Promise<void> {
    const cleaned = apiFolderPath.trim().replace(/\/+/g, '/');
    if (!cleaned || cleaned === '/') return;
    const normalized = cleaned.startsWith('/') ? cleaned : `/${cleaned}`;
    if (this.ensuredFolders.has(normalized)) return;

    const response = await this.authorizedFetch((token) =>
      this.performFetch(`${DROPBOX_API_BASE}/files/create_folder_v2`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          path: normalized,
          autorename: false,
        }),
      })
    );

    if (response.ok) {
      this.ensuredFolders.add(normalized);
      return;
    }

    const err = await this.buildApiError(
      response,
      `Dropbox create_folder_v2 failed for ${normalized}`
    );
    if (response.status === 409 && err.code === 'CONFLICT') {
      this.ensuredFolders.add(normalized);
      return;
    }
    this.throwLoggedError(err, 'ensureFolderExists');
  }

  async listDirectory(relativePath: string): Promise<CloudFileEntry[]> {
    const normRelative = normalizeRelativePosixPath(relativePath);
    const apiPath = this.toBooksApiPath(normRelative);
    let result = await this.collectListFolderEntries(apiPath);

    if (
      !result.ok &&
      !normRelative &&
      this.booksSubfolder &&
      !this.ensuredFolders.has(`/${this.booksSubfolder}`) &&
      result.err.status === 409 &&
      isNotFoundSummary(result.err.summary)
    ) {
      await this.ensureFolderExists(`/${this.booksSubfolder}`);
      result = await this.collectListFolderEntries(apiPath);
    }

    if (!result.ok) {
      this.throwLoggedError(result.err, '/files/list_folder');
    }

    if (this.booksSubfolder) {
      this.ensuredFolders.add(`/${this.booksSubfolder}`);
    }

    return result.entries
      .filter((item) => item['.tag'] === 'file' || item['.tag'] === 'folder')
      .map((item) => this.mapMetadataToCloudEntry(item));
  }

  async searchFiles(query: string, basePath = ''): Promise<CloudFileEntry[]> {
    const trimmed = query.trim();
    if (!trimmed) return [];

    const normBase = normalizeRelativePosixPath(basePath);
    const apiPath = this.toBooksApiPath(normBase);
    const options: Record<string, unknown> = {
      max_results: 100,
      file_status: 'active',
      filename_only: false,
    };
    if (apiPath) {
      options.path = apiPath;
    }

    const matches: DropboxSearchMatchV2[] = [];
    let firstRes = await this.apiRpcNoThrow<DropboxSearchV2Response>('/files/search_v2', {
      query: trimmed,
      options,
    });
    if (
      !firstRes.ok &&
      !normBase &&
      this.booksSubfolder &&
      !this.ensuredFolders.has(`/${this.booksSubfolder}`) &&
      firstRes.err.status === 409 &&
      isNotFoundSummary(firstRes.err.summary)
    ) {
      await this.ensureFolderExists(`/${this.booksSubfolder}`);
      firstRes = await this.apiRpcNoThrow<DropboxSearchV2Response>('/files/search_v2', {
        query: trimmed,
        options,
      });
    }
    if (!firstRes.ok) {
      this.throwLoggedError(firstRes.err, '/files/search_v2');
    }
    if (this.booksSubfolder) {
      this.ensuredFolders.add(`/${this.booksSubfolder}`);
    }

    let page = firstRes.data;
    if (Array.isArray(page.matches)) {
      matches.push(...page.matches);
    }

    while (page.has_more && page.cursor && matches.length < 200) {
      page = await this.apiRpc<DropboxSearchV2Response>('/files/search/continue_v2', {
        cursor: page.cursor,
      });
      if (Array.isArray(page.matches)) {
        matches.push(...page.matches);
      }
    }

    const out: CloudFileEntry[] = [];
    for (const match of matches) {
      const item = match.metadata?.metadata;
      if (!item) continue;
      if (item['.tag'] === 'folder') {
        out.push(this.mapMetadataToCloudEntry(item));
      } else if (item['.tag'] === 'file' && isSupportedCloudBookFileName(item.name)) {
        out.push(this.mapMetadataToCloudEntry(item));
      }
    }
    return out;
  }

  async getFileMeta(relativePath: string): Promise<CloudFileEntry | null> {
    const apiPath = this.toBooksApiPath(relativePath);
    if (!apiPath) return null;

    const response = await this.authorizedFetch((token) =>
      this.performFetch(`${DROPBOX_API_BASE}/files/get_metadata`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          path: apiPath,
          include_deleted: false,
        }),
      })
    );

    if (!response.ok) {
      const err = await this.buildApiError(response, 'Dropbox get_metadata failed');
      if (response.status === 409 && isNotFoundSummary(err.summary)) {
        return null;
      }
      this.throwLoggedError(err, 'getFileMeta');
    }

    const item = (await response.json()) as DropboxMetadataItem;
    if (item['.tag'] !== 'file' && item['.tag'] !== 'folder') {
      return null;
    }
    return this.mapMetadataToCloudEntry(item);
  }

  async downloadFileStream(
    relativePath: string,
    signal?: AbortSignal
  ): Promise<ReadableStream<Uint8Array>> {
    const res = await this.downloadFileRange(relativePath, { signal });
    return res.stream;
  }

  async downloadFileRange(
    relativePath: string,
    options?: RangeDownloadOptions
  ): Promise<RangeDownloadResponse> {
    const apiPath = this.toBooksApiPath(relativePath);
    const rangeHeader = formatHttpRangeHeader(options);
    const response = await this.authorizedFetch((token) =>
      this.performFetch(`${DROPBOX_CONTENT_BASE}/files/download`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Dropbox-API-Arg': encodeDropboxApiArg({ path: apiPath }),
          ...(rangeHeader ? { Range: rangeHeader } : {}),
        },
        signal: options?.signal,
      })
    );

    if (response.status === 416) {
      throw new CloudStorageError({
        code: 'RANGE_NOT_SATISFIABLE',
        providerType: 'dropbox',
        status: 416,
        message: 'Dropbox download range not satisfiable (416)',
      });
    }

    if (!response.ok && response.status !== 206) {
      const err = await this.buildApiError(response, `Dropbox download failed for ${relativePath}`);
      this.throwLoggedError(err, 'downloadFileRange');
    }

    const contentRange = parseContentRangeHeader(response.headers.get('Content-Range'));
    let rev: string | undefined;
    let apiSize: number | undefined;
    let lastModified: number | undefined;
    const apiResultRaw = response.headers.get('Dropbox-API-Result');
    if (apiResultRaw) {
      try {
        const meta = JSON.parse(apiResultRaw) as Partial<DropboxMetadataItem>;
        rev = typeof meta.rev === 'string' && meta.rev.trim() ? meta.rev.trim() : undefined;
        if (typeof meta.size === 'number' && Number.isFinite(meta.size) && meta.size >= 0) {
          apiSize = meta.size;
        }
        if (meta.server_modified) {
          const parsedMtime = Date.parse(meta.server_modified);
          if (Number.isFinite(parsedMtime) && parsedMtime > 0) {
            lastModified = parsedMtime;
          }
        }
      } catch {
        // Ignore malformed Dropbox-API-Result JSON header.
      }
    }

    const lenHdr = response.headers.get('Content-Length');
    const contentLen = lenHdr ? Number(lenHdr) : NaN;
    const totalSize =
      apiSize ??
      contentRange.totalSize ??
      (response.status === 200 && Number.isFinite(contentLen) && contentLen >= 0
        ? contentLen
        : undefined);

    return {
      stream: readStreamFallbackFromResponse(response),
      status: response.status,
      contentRangeStart: contentRange.start,
      contentRangeEnd: contentRange.end,
      totalSize,
      eTag: rev,
      rev,
      lastModified,
    };
  }

  async createFolder(parentPath: string, folderName: string): Promise<void> {
    const validName = validateCloudEntryName(folderName);
    if (!validName) {
      throw new DropboxApiError('Invalid folder name', 400, 'malformed_path', 'INVALID_PATH');
    }
    const targetRel = joinRelativePosixPath(parentPath, validName);
    const apiPath = this.toBooksApiPath(targetRel);
    const response = await this.authorizedFetch((token) =>
      this.performFetch(`${DROPBOX_API_BASE}/files/create_folder_v2`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ path: apiPath, autorename: false }),
      })
    );
    if (!response.ok) {
      const err = await this.buildApiError(response, `Dropbox createFolder failed for ${apiPath}`);
      this.throwLoggedError(err, 'createFolder');
    }
  }

  async uploadFile(
    parentPath: string,
    file: File,
    onProgress?: (loaded: number, total: number) => void,
    signal?: AbortSignal
  ): Promise<void> {
    if (signal?.aborted) {
      throw new DOMException('Aborted', 'AbortError');
    }
    const validName = validateCloudEntryName(file.name);
    if (!validName) {
      throw new DropboxApiError('Invalid file name', 400, 'malformed_path', 'INVALID_PATH');
    }
    const targetRel = joinRelativePosixPath(parentPath, validName);
    const apiPath = this.toBooksApiPath(targetRel);
    const total = file.size;
    onProgress?.(0, total);

    if (total <= this.uploadSessionThresholdBytes) {
      const bytes = new Uint8Array(await file.arrayBuffer());
      if (signal?.aborted) {
        throw new DOMException('Aborted', 'AbortError');
      }
      const response = await this.authorizedFetch((token) =>
        this.performFetch(`${DROPBOX_CONTENT_BASE}/files/upload`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/octet-stream',
            'Dropbox-API-Arg': encodeDropboxApiArg({
              path: apiPath,
              mode: 'overwrite',
              autorename: false,
              mute: false,
            }),
          },
          body: bytes,
          signal,
        })
      );
      if (!response.ok) {
        const err = await this.buildApiError(response, `Dropbox uploadFile failed for ${apiPath}`);
        this.throwLoggedError(err, 'uploadFile');
      }
      onProgress?.(total, total);
      return;
    }

    // Large file (> 140 MB): chunked upload session (`start` -> `append_v2` -> `finish`)
    const chunkSize = Math.max(1, this.uploadChunkSizeBytes);
    let offset = 0;
    let sessionId = '';

    while (offset < total) {
      if (signal?.aborted) {
        throw new DOMException('Aborted', 'AbortError');
      }
      const end = Math.min(total, offset + chunkSize);
      const chunkBuf = new Uint8Array(await file.slice(offset, end).arrayBuffer());
      if (signal?.aborted) {
        throw new DOMException('Aborted', 'AbortError');
      }

      if (offset === 0) {
        const startResp = await this.authorizedFetch((token) =>
          this.performFetch(`${DROPBOX_CONTENT_BASE}/files/upload_session/start`, {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${token}`,
              'Content-Type': 'application/octet-stream',
              'Dropbox-API-Arg': encodeDropboxApiArg({ close: false }),
            },
            body: chunkBuf,
            signal,
          })
        );
        if (!startResp.ok) {
          const err = await this.buildApiError(startResp, 'Dropbox upload_session/start failed');
          this.throwLoggedError(err, 'upload_session/start');
        }
        const json = (await startResp.json()) as { session_id?: string };
        if (!json.session_id) {
          throw new DropboxApiError(
            'Missing Dropbox upload session_id',
            500,
            undefined,
            'SERVER_ERROR'
          );
        }
        sessionId = json.session_id;
        offset = end;
        onProgress?.(offset, total);
        if (offset === total) {
          const finishOnlyResp = await this.authorizedFetch((token) =>
            this.performFetch(`${DROPBOX_CONTENT_BASE}/files/upload_session/finish`, {
              method: 'POST',
              headers: {
                Authorization: `Bearer ${token}`,
                'Content-Type': 'application/octet-stream',
                'Dropbox-API-Arg': encodeDropboxApiArg({
                  cursor: { session_id: sessionId, offset },
                  commit: {
                    path: apiPath,
                    mode: 'overwrite',
                    autorename: false,
                    mute: false,
                  },
                }),
              },
              body: new Uint8Array(0),
              signal,
            })
          );
          if (!finishOnlyResp.ok) {
            const err = await this.buildApiError(
              finishOnlyResp,
              'Dropbox upload_session/finish failed'
            );
            this.throwLoggedError(err, 'upload_session/finish');
          }
        }
      } else if (end < total) {
        const appendResp = await this.authorizedFetch((token) =>
          this.performFetch(`${DROPBOX_CONTENT_BASE}/files/upload_session/append_v2`, {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${token}`,
              'Content-Type': 'application/octet-stream',
              'Dropbox-API-Arg': encodeDropboxApiArg({
                cursor: { session_id: sessionId, offset },
                close: false,
              }),
            },
            body: chunkBuf,
            signal,
          })
        );
        if (!appendResp.ok) {
          const err = await this.buildApiError(
            appendResp,
            'Dropbox upload_session/append_v2 failed'
          );
          this.throwLoggedError(err, 'upload_session/append_v2');
        }
        offset = end;
        onProgress?.(offset, total);
      } else {
        const finishResp = await this.authorizedFetch((token) =>
          this.performFetch(`${DROPBOX_CONTENT_BASE}/files/upload_session/finish`, {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${token}`,
              'Content-Type': 'application/octet-stream',
              'Dropbox-API-Arg': encodeDropboxApiArg({
                cursor: { session_id: sessionId, offset },
                commit: {
                  path: apiPath,
                  mode: 'overwrite',
                  autorename: false,
                  mute: false,
                },
              }),
            },
            body: chunkBuf,
            signal,
          })
        );
        if (!finishResp.ok) {
          const err = await this.buildApiError(finishResp, 'Dropbox upload_session/finish failed');
          this.throwLoggedError(err, 'upload_session/finish');
        }
        offset = end;
        onProgress?.(offset, total);
      }
    }
  }

  async renameEntry(entryPath: string, newName: string, _isFolder: boolean): Promise<void> {
    const validName = validateCloudEntryName(newName);
    if (!validName) {
      throw new DropboxApiError('Invalid entry name', 400, 'malformed_path', 'INVALID_PATH');
    }
    const normSrc = normalizeRelativePosixPath(entryPath);
    if (!normSrc) {
      throw new DropboxApiError('Source path is required', 400, 'malformed_path', 'INVALID_PATH');
    }
    const lastSlash = normSrc.lastIndexOf('/');
    const parent = lastSlash > 0 ? normSrc.slice(0, lastSlash) : '';
    const destRel = joinRelativePosixPath(parent, validName);
    const fromPath = this.toBooksApiPath(normSrc);
    const toPath = this.toBooksApiPath(destRel);
    if (fromPath === toPath) return;

    const response = await this.authorizedFetch((token) =>
      this.performFetch(`${DROPBOX_API_BASE}/files/move_v2`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          from_path: fromPath,
          to_path: toPath,
          autorename: false,
        }),
      })
    );
    if (!response.ok) {
      const err = await this.buildApiError(response, `Dropbox renameEntry failed for ${fromPath}`);
      this.throwLoggedError(err, 'renameEntry');
    }
  }

  async deleteEntry(entryPath: string, _isFolder: boolean): Promise<void> {
    const normSrc = normalizeRelativePosixPath(entryPath);
    if (!normSrc) {
      throw new DropboxApiError('Delete path is required', 400, 'malformed_path', 'INVALID_PATH');
    }
    const apiPath = this.toBooksApiPath(normSrc);
    const response = await this.authorizedFetch((token) =>
      this.performFetch(`${DROPBOX_API_BASE}/files/delete_v2`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ path: apiPath }),
      })
    );
    if (!response.ok) {
      const err = await this.buildApiError(response, `Dropbox deleteEntry failed for ${apiPath}`);
      this.throwLoggedError(err, 'deleteEntry');
    }
  }

  // -------------------- SyncProvider --------------------

  private async downloadRawApiPath(apiPath: string, operation: string): Promise<Response | null> {
    const response = await this.authorizedFetch((token) =>
      this.performFetch(`${DROPBOX_CONTENT_BASE}/files/download`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Dropbox-API-Arg': encodeDropboxApiArg({ path: apiPath }),
        },
      })
    );

    if (!response.ok) {
      const err = await this.buildApiError(response, `Dropbox ${operation} failed for ${apiPath}`);
      if (response.status === 409 && err.code === 'NOT_FOUND') {
        return null;
      }
      this.throwLoggedError(err, operation);
    }

    return response;
  }

  private async readRawApiPath(apiPath: string, operation: string): Promise<Uint8Array | null> {
    const response = await this.downloadRawApiPath(apiPath, operation);
    return response ? new Uint8Array(await response.arrayBuffer()) : null;
  }

  private async writeRawApiPath(
    apiPath: string,
    data: Uint8Array,
    operation: string,
    mode: 'overwrite' | 'add' | { '.tag': 'update'; update: string } = 'overwrite'
  ): Promise<void> {
    const bodyCopy = new Uint8Array(data.byteLength);
    bodyCopy.set(data);

    const response = await this.authorizedFetch((token) =>
      this.performFetch(`${DROPBOX_CONTENT_BASE}/files/upload`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          // Dropbox /2/files/upload strictly requires application/octet-stream (not application/json or gzip).
          'Content-Type': 'application/octet-stream',
          'Dropbox-API-Arg': encodeDropboxApiArg({
            path: apiPath,
            mode,
            // Without strict_conflict, Dropbox can recreate a deleted update target.
            ...(mode !== 'overwrite' && { strict_conflict: true }),
            autorename: false,
            mute: true,
          }),
        },
        body: bodyCopy,
      })
    );

    if (!response.ok) {
      const err = await this.buildApiError(response, `Dropbox ${operation} failed for ${apiPath}`);
      if (mode !== 'overwrite' && err.code === 'CONFLICT') throw err;
      if (
        (typeof mode === 'object' && err.code === 'NOT_FOUND') ||
        (mode !== 'overwrite' && response.status === 412)
      ) {
        throw new DropboxApiError(
          err.message,
          response.status,
          err.summary,
          'CONFLICT',
          err.rawDetail
        );
      }
      this.throwLoggedError(err, operation);
    }
  }

  async readCloudConfigFile(): Promise<Uint8Array | null> {
    if (this.cloudConfigChecked) {
      return this.cachedCloudConfigBytes ? new Uint8Array(this.cachedCloudConfigBytes) : null;
    }

    // Check root listing first (`200 OK`) so absent `/.cloudreader` or `cloud-config.json`
    // never triggers speculative `/2/files/download` or `/2/files/list_folder` 409 errors.
    const rootRes = await this.collectListFolderEntries('').catch(() => null);
    if (!rootRes || !rootRes.ok) {
      return null;
    }

    const syncTopSegment = this.syncFolder.split('/')[0]?.toLowerCase() ?? '.cloudreader';
    const hasSyncRootFolder = rootRes.entries.some(
      (item) => item['.tag'] === 'folder' && item.name.toLowerCase() === syncTopSegment
    );

    if (hasSyncRootFolder) {
      const syncFolderApiPath = `/${this.syncFolder}`.replace(/\/+/g, '/');
      const syncFolderRes = await this.collectListFolderEntries(syncFolderApiPath).catch(
        () => null
      );
      const hasUnifiedConfig = Boolean(
        syncFolderRes?.ok &&
        syncFolderRes.entries.some(
          (item) => item['.tag'] === 'file' && item.name.toLowerCase() === 'cloud-config.json'
        )
      );
      if (hasUnifiedConfig) {
        const bytes = await this.readRawApiPath(
          this.toSyncApiPath('cloud-config.json'),
          'readCloudConfigFile'
        );
        this.cloudConfigChecked = true;
        this.cachedCloudConfigBytes = bytes ? new Uint8Array(bytes) : null;
        return bytes;
      }
    }

    // Graceful legacy fallback: check root `/cloud-config.json` only if present in root listing.
    const hasLegacyRootConfig = rootRes.entries.some(
      (item) => item['.tag'] === 'file' && item.name.toLowerCase() === 'cloud-config.json'
    );
    if (hasLegacyRootConfig) {
      const legacyBytes = await this.readRawApiPath('/cloud-config.json', 'readCloudConfigFile');
      this.cloudConfigChecked = true;
      this.cachedCloudConfigBytes = legacyBytes ? new Uint8Array(legacyBytes) : null;
      return legacyBytes;
    }

    this.cloudConfigChecked = true;
    this.cachedCloudConfigBytes = null;
    return null;
  }

  async writeCloudConfigFile(data: Uint8Array): Promise<void> {
    await this.writeRawApiPath(
      this.toSyncApiPath('cloud-config.json'),
      data,
      'writeCloudConfigFile'
    );
    this.cloudConfigChecked = true;
    this.cachedCloudConfigBytes = new Uint8Array(data);
  }

  async readSyncFile(relativePath: string): Promise<Uint8Array | null> {
    return this.readRawApiPath(this.toSyncApiPath(relativePath), 'readSyncFile');
  }

  async readVersionedSyncFile(path: string) {
    const response = await this.downloadRawApiPath(
      this.toSyncApiPath(path),
      'readVersionedSyncFile'
    );
    if (!response) return { data: null, version: null };
    let rev: unknown;
    try {
      rev = JSON.parse(response.headers.get('Dropbox-API-Result') ?? 'null')?.rev;
    } catch {
      /* Missing or malformed metadata cannot authorize an update. */
    }
    if (typeof rev !== 'string' || !rev.trim()) {
      throw new DropboxApiError(
        'Missing revision in Dropbox-API-Result on download',
        response.status
      );
    }
    return { data: new Uint8Array(await response.arrayBuffer()), version: rev };
  }

  async writeVersionedSyncFile(
    path: string,
    data: Uint8Array,
    expectedVersion: string | null,
    _contentType?: string
  ): Promise<void> {
    const mode =
      expectedVersion === null ? 'add' : { '.tag': 'update' as const, update: expectedVersion };
    await this.writeRawApiPath(this.toSyncApiPath(path), data, 'writeVersionedSyncFile', mode);
  }

  async getSyncFileMeta(relativePath: string): Promise<SyncFileMeta | null> {
    const apiPath = this.toSyncApiPath(relativePath);
    const response = await this.authorizedFetch((token) =>
      this.performFetch(`${DROPBOX_API_BASE}/files/get_metadata`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ path: apiPath }),
      })
    );
    if (!response.ok) {
      return null;
    }
    const meta = (await response.json()) as {
      rev?: string;
      size?: number;
      server_modified?: string;
      client_modified?: string;
    };
    const mtime = Date.parse(meta.server_modified || meta.client_modified || '');
    return {
      eTag: meta.rev,
      size: typeof meta.size === 'number' ? meta.size : undefined,
      mtime: Number.isFinite(mtime) ? mtime : undefined,
    };
  }

  async writeSyncFile(
    relativePath: string,
    data: Uint8Array,
    _contentType = 'application/octet-stream'
  ): Promise<void> {
    await this.writeRawApiPath(this.toSyncApiPath(relativePath), data, 'writeSyncFile');
  }

  async deleteSyncFile(relativePath: string): Promise<void> {
    const apiPath = this.toSyncApiPath(relativePath);
    const response = await this.authorizedFetch((token) =>
      this.performFetch(`${DROPBOX_API_BASE}/files/delete_v2`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ path: apiPath }),
      })
    );

    if (!response.ok) {
      const err = await this.buildApiError(
        response,
        `Dropbox deleteSyncFile failed for ${relativePath}`
      );
      if (response.status === 409 && isNotFoundSummary(err.summary)) {
        return;
      }
      this.throwLoggedError(err, 'deleteSyncFile');
    }
  }
}
