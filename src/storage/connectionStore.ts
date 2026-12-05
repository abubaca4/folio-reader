import { useEffect, useState } from 'preact/hooks';
import {
  computeRuntimeRedirectUri,
  DEFAULT_DROPBOX_APP_KEY,
  type DropboxKeyValueStorage,
  DropboxProvider,
  type DropboxProviderOptions,
} from './dropbox/DropboxProvider';
import type { BookSourceProvider, SyncProvider } from './providers';

const CONNECTIONS_STORAGE_KEY = 'folio-reader-connections-v1';
const PENDING_OAUTH_STORAGE_KEY = 'folio-reader:oauth:pending';

export interface DropboxConnectionConfig {
  sourceId: string;
  providerType: 'dropbox';
  displayName: string;
  appKey: string;
  booksSubfolder: string;
  syncFolder: string;
  accountLabel?: string;
  enabled: boolean;
  lastConnectedAt?: number;
}

export type CloudConnectionConfig = DropboxConnectionConfig;

export interface ConnectionRegistryState {
  connections: CloudConnectionConfig[];
  activeSyncSourceId: string | null;
}

export interface PendingOAuthSession {
  sourceId: string;
  providerType: 'dropbox';
  createdAt: number;
}

export interface OAuthCallbackOutcome {
  handled: boolean;
  sourceId?: string;
  error?: string;
}

export interface ConnectionStoreOptions {
  storage?: DropboxKeyValueStorage;
  sessionStorage?: DropboxKeyValueStorage;
  /** Optional async hydration hook (e.g. async encrypted storage / remote config restore). */
  hydrate?: () => Promise<void>;
  providerFactoryOptions?: Pick<
    DropboxProviderOptions,
    'fetchFn' | 'tokenStorage' | 'pkceStorage' | 'onAuthorizeRedirect' | 'now'
  >;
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

function resolveBrowserStorage(kind: 'local' | 'session'): DropboxKeyValueStorage {
  try {
    const candidate =
      kind === 'session' ? globalThis.sessionStorage : globalThis.localStorage;
    if (
      candidate &&
      typeof candidate.getItem === 'function' &&
      typeof candidate.setItem === 'function'
    ) {
      return candidate;
    }
  } catch {
    // Fall back to in-memory storage when web storage is unavailable.
  }
  if (kind === 'session') {
    return resolveBrowserStorage('local');
  }
  return createMemoryStorage();
}

function sanitizeRegistryState(raw: unknown): ConnectionRegistryState {
  if (!raw || typeof raw !== 'object') {
    return { connections: [], activeSyncSourceId: null };
  }
  const obj = raw as Partial<ConnectionRegistryState>;
  const connections: CloudConnectionConfig[] = [];
  if (Array.isArray(obj.connections)) {
    for (const item of obj.connections) {
      if (!item || typeof item !== 'object') continue;
      if (item.providerType !== 'dropbox') continue;
      const sourceId = typeof item.sourceId === 'string' && item.sourceId.trim() ? item.sourceId.trim() : '';
      if (!sourceId) continue;
      connections.push({
        sourceId,
        providerType: 'dropbox',
        displayName:
          typeof item.displayName === 'string' && item.displayName.trim()
            ? item.displayName.trim()
            : 'Dropbox',
        appKey: typeof item.appKey === 'string' ? item.appKey.trim() : DEFAULT_DROPBOX_APP_KEY,
        booksSubfolder: typeof item.booksSubfolder === 'string' ? item.booksSubfolder : '',
        syncFolder:
          typeof item.syncFolder === 'string' && item.syncFolder.trim()
            ? item.syncFolder.trim()
            : '.cloudreader',
        accountLabel:
          typeof item.accountLabel === 'string' && item.accountLabel.trim()
            ? item.accountLabel.trim()
            : undefined,
        enabled: item.enabled !== false,
        lastConnectedAt: typeof item.lastConnectedAt === 'number' ? item.lastConnectedAt : undefined,
      });
    }
  }
  const activeSyncSourceId =
    typeof obj.activeSyncSourceId === 'string' &&
    connections.some((c) => c.sourceId === obj.activeSyncSourceId)
      ? obj.activeSyncSourceId
      : null;
  return { connections, activeSyncSourceId };
}

/**
 * Strips `code`, `state`, `error`, and `error_description` OAuth params while preserving path,
 * unrelated query params, and hash route (`#/settings`, `#/reader/...`).
 */
export function buildCleanUrlWithoutOAuthParams(currentHref: string): string {
  const url = new URL(currentHref);
  url.searchParams.delete('code');
  url.searchParams.delete('state');
  url.searchParams.delete('error');
  url.searchParams.delete('error_description');
  const query = url.searchParams.toString();
  return `${url.pathname}${query ? `?${query}` : ''}${url.hash}`;
}

export class ConnectionStore {
  private readonly storage: DropboxKeyValueStorage;
  private readonly sessionStorage: DropboxKeyValueStorage;
  private readonly providerFactoryOptions: ConnectionStoreOptions['providerFactoryOptions'];
  private readonly providerCache = new Map<string, DropboxProvider>();
  private readonly listeners = new Set<(state: ConnectionRegistryState) => void>();
  private readonly hydrationPromise: Promise<ConnectionRegistryState>;

  constructor(options: ConnectionStoreOptions = {}) {
    this.storage = options.storage ?? resolveBrowserStorage('local');
    this.sessionStorage = options.sessionStorage ?? resolveBrowserStorage('session');
    this.providerFactoryOptions = options.providerFactoryOptions;
    if (options.hydrate) {
      this.hydrationPromise = Promise.resolve(options.hydrate())
        .then(() => {
          this.providerCache.clear();
          const state = this.getState();
          for (const listener of this.listeners) {
            listener(state);
          }
          return state;
        })
        .catch(() => this.getState());
    } else {
      this.hydrationPromise = Promise.resolve(this.getState());
    }
  }

  /**
   * Resolves once any async connection/token storage hydration has completed.
   */
  waitForHydration(): Promise<ConnectionRegistryState> {
    return this.hydrationPromise;
  }

  getState(): ConnectionRegistryState {
    try {
      const raw = this.storage.getItem(CONNECTIONS_STORAGE_KEY);
      if (!raw) return { connections: [], activeSyncSourceId: null };
      return sanitizeRegistryState(JSON.parse(raw));
    } catch {
      return { connections: [], activeSyncSourceId: null };
    }
  }

  private saveState(next: ConnectionRegistryState): void {
    const normalized = sanitizeRegistryState(next);
    this.storage.setItem(CONNECTIONS_STORAGE_KEY, JSON.stringify(normalized));
    for (const listener of this.listeners) {
      listener(normalized);
    }
  }

  subscribe(listener: (state: ConnectionRegistryState) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  listConnections(): CloudConnectionConfig[] {
    return this.getState().connections;
  }

  getConnection(sourceId: string): CloudConnectionConfig | undefined {
    return this.getState().connections.find((c) => c.sourceId === sourceId);
  }

  getActiveSyncSourceId(): string | null {
    return this.getState().activeSyncSourceId;
  }

  setActiveSyncSourceId(sourceId: string | null): void {
    const state = this.getState();
    const resolved =
      sourceId && state.connections.some((c) => c.sourceId === sourceId && c.enabled)
        ? sourceId
        : null;
    this.saveState({ ...state, activeSyncSourceId: resolved });
  }

  upsertDropboxConnection(
    input: Partial<Omit<DropboxConnectionConfig, 'providerType'>> & { sourceId?: string }
  ): DropboxConnectionConfig {
    const state = this.getState();
    const sourceId = input.sourceId?.trim() || 'dropbox:default';
    const existingIdx = state.connections.findIndex((c) => c.sourceId === sourceId);
    const existing = existingIdx >= 0 ? state.connections[existingIdx] : undefined;

    const nextConfig: DropboxConnectionConfig = {
      sourceId,
      providerType: 'dropbox',
      displayName: input.displayName?.trim() || existing?.displayName || 'Dropbox',
      appKey: (input.appKey ?? existing?.appKey ?? DEFAULT_DROPBOX_APP_KEY).trim(),
      booksSubfolder: input.booksSubfolder ?? existing?.booksSubfolder ?? '',
      syncFolder: input.syncFolder?.trim() || existing?.syncFolder || '.cloudreader',
      accountLabel: input.accountLabel?.trim() || existing?.accountLabel,
      enabled: input.enabled ?? existing?.enabled ?? true,
      lastConnectedAt: input.lastConnectedAt ?? existing?.lastConnectedAt,
    };

    const nextConnections = [...state.connections];
    if (existingIdx >= 0) {
      nextConnections[existingIdx] = nextConfig;
    } else {
      nextConnections.push(nextConfig);
    }

    // Drop cached provider instance so updated appKey / subfolder / label take effect cleanly.
    this.providerCache.delete(sourceId);
    this.saveState({ ...state, connections: nextConnections });
    return nextConfig;
  }

  async removeConnection(sourceId: string): Promise<void> {
    const provider = this.getDropboxProviderInstance(sourceId);
    if (provider) {
      await provider.logout();
      this.providerCache.delete(sourceId);
    }
    const state = this.getState();
    const nextConnections = state.connections.filter((c) => c.sourceId !== sourceId);
    const nextSyncId = state.activeSyncSourceId === sourceId ? null : state.activeSyncSourceId;
    this.saveState({ connections: nextConnections, activeSyncSourceId: nextSyncId });
  }

  private getDropboxProviderInstance(sourceId: string): DropboxProvider | undefined {
    const config = this.getConnection(sourceId);
    if (!config || !config.enabled) return undefined;

    const existing = this.providerCache.get(sourceId);
    if (existing) {
      existing.setAppKey(config.appKey);
      existing.setBooksSubfolder(config.booksSubfolder);
      return existing;
    }

    const provider = new DropboxProvider({
      sourceId: config.sourceId,
      displayName: config.displayName,
      appKey: config.appKey,
      booksSubfolder: config.booksSubfolder,
      syncFolder: config.syncFolder,
      accountLabel: config.accountLabel,
      ...this.providerFactoryOptions,
      onTokensChanged: (tokens) => {
        const latest = this.getState();
        const idx = latest.connections.findIndex((c) => c.sourceId === config.sourceId);
        if (idx >= 0 && tokens) {
          const updated = [...latest.connections];
          updated[idx] = {
            ...updated[idx]!,
            accountLabel: tokens.accountLabel ?? updated[idx]!.accountLabel,
            lastConnectedAt: (this.providerFactoryOptions?.now ?? Date.now)(),
          };
          this.saveState({ ...latest, connections: updated });
        }
      },
    });
    this.providerCache.set(sourceId, provider);
    return provider;
  }

  getBookSourceProviders(): BookSourceProvider[] {
    const out: BookSourceProvider[] = [];
    for (const conn of this.getState().connections) {
      if (!conn.enabled) continue;
      const p = this.getDropboxProviderInstance(conn.sourceId);
      if (p) out.push(p);
    }
    return out;
  }

  getBookSourceProvider(sourceId: string): BookSourceProvider | undefined {
    return this.getDropboxProviderInstance(sourceId);
  }

  getActiveSyncProvider(): SyncProvider | null {
    const state = this.getState();
    if (!state.activeSyncSourceId) return null;
    return this.getDropboxProviderInstance(state.activeSyncSourceId) ?? null;
  }

  /**
   * Prepare an OAuth 2.0 PKCE authorize URL for Dropbox and record pending source identity
   * in session storage before redirecting the browser.
   */
  async createPendingDropboxAuth(options?: {
    sourceId?: string;
    appKey?: string;
    displayName?: string;
    booksSubfolder?: string;
    redirectUri?: string;
  }): Promise<{ url: string; state: string; sourceId: string; redirectUri: string }> {
    const cfg = this.upsertDropboxConnection({
      sourceId: options?.sourceId ?? 'dropbox:default',
      appKey: options?.appKey,
      displayName: options?.displayName,
      booksSubfolder: options?.booksSubfolder,
      enabled: true,
    });

    const provider = this.getDropboxProviderInstance(cfg.sourceId);
    if (!provider) {
      throw new Error(`Unable to initialize DropboxProvider for ${cfg.sourceId}`);
    }

    const pending: PendingOAuthSession = {
      sourceId: cfg.sourceId,
      providerType: 'dropbox',
      createdAt: (this.providerFactoryOptions?.now ?? Date.now)(),
    };
    this.sessionStorage.setItem(PENDING_OAUTH_STORAGE_KEY, JSON.stringify(pending));

    const req = await provider.createAuthorizationRequest(
      options?.redirectUri ?? computeRuntimeRedirectUri()
    );
    return {
      ...req,
      sourceId: cfg.sourceId,
    };
  }

  private readPendingOAuth(): PendingOAuthSession | null {
    try {
      const raw = this.sessionStorage.getItem(PENDING_OAUTH_STORAGE_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw) as Partial<PendingOAuthSession>;
      if (typeof parsed.sourceId === 'string' && parsed.sourceId.trim()) {
        return {
          sourceId: parsed.sourceId.trim(),
          providerType: 'dropbox',
          createdAt: typeof parsed.createdAt === 'number' ? parsed.createdAt : 0,
        };
      }
      return null;
    } catch {
      return null;
    }
  }

  /**
   * Complete a Dropbox OAuth 2.0 PKCE redirect callback (`?code=...&state=...`) on startup.
   * Strips OAuth query parameters via `history.replaceState` while preserving hash routes.
   */
  async completeOAuthRedirectCallback(
    currentUrl?: string,
    replaceUrlFn?: (cleanUrl: string) => void
  ): Promise<OAuthCallbackOutcome> {
    const href =
      currentUrl ?? (typeof window !== 'undefined' ? window.location.href : 'http://localhost/');
    const parsedUrl = new URL(href);
    const hasCode = parsedUrl.searchParams.has('code');
    const hasError = parsedUrl.searchParams.has('error');

    if (!hasCode && !hasError) {
      return { handled: false };
    }

    const pending = this.readPendingOAuth();
    this.sessionStorage.removeItem(PENDING_OAUTH_STORAGE_KEY);

    const cleanUrl = buildCleanUrlWithoutOAuthParams(href);
    const applyCleanUrl =
      replaceUrlFn ??
      ((nextUrl: string) => {
        if (typeof window !== 'undefined' && typeof window.history?.replaceState === 'function') {
          window.history.replaceState(null, '', nextUrl);
        }
      });

    if (hasError) {
      applyCleanUrl(cleanUrl);
      const errCode = parsedUrl.searchParams.get('error') ?? 'oauth_error';
      const errDesc = parsedUrl.searchParams.get('error_description') ?? errCode;
      return {
        handled: true,
        sourceId: pending?.sourceId,
        error: errDesc,
      };
    }

    const targetSourceId =
      pending?.sourceId ?? this.getState().connections[0]?.sourceId ?? 'dropbox:default';
    if (!this.getConnection(targetSourceId)) {
      this.upsertDropboxConnection({ sourceId: targetSourceId, enabled: true });
    }
    const provider = this.getDropboxProviderInstance(targetSourceId);
    if (!provider) {
      applyCleanUrl(cleanUrl);
      return {
        handled: true,
        sourceId: targetSourceId,
        error: `Dropbox connection "${targetSourceId}" could not be initialized`,
      };
    }

    try {
      const tokens = await provider.handleOAuthCallback(href);
      applyCleanUrl(cleanUrl);

      const latest = this.getState();
      const idx = latest.connections.findIndex((c) => c.sourceId === targetSourceId);
      const nextConnections = [...latest.connections];
      if (idx >= 0) {
        nextConnections[idx] = {
          ...nextConnections[idx]!,
          enabled: true,
          accountLabel: tokens.accountLabel ?? provider.getAccountLabel(),
          lastConnectedAt: (this.providerFactoryOptions?.now ?? Date.now)(),
        };
      }
      const nextSyncId = latest.activeSyncSourceId ?? targetSourceId;
      this.saveState({
        connections: nextConnections,
        activeSyncSourceId: nextSyncId,
      });

      return { handled: true, sourceId: targetSourceId };
    } catch (err) {
      applyCleanUrl(cleanUrl);
      return {
        handled: true,
        sourceId: targetSourceId,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }
}

let defaultConnectionStore: ConnectionStore | null = null;

export function getConnectionStore(): ConnectionStore {
  if (!defaultConnectionStore) {
    defaultConnectionStore = new ConnectionStore();
  }
  return defaultConnectionStore;
}

export function resetConnectionStoreForTests(): void {
  defaultConnectionStore = null;
}

export function setConnectionStoreForTests(store: ConnectionStore | null): void {
  defaultConnectionStore = store;
}

export function useCloudConnections(): [ConnectionRegistryState, ConnectionStore] {
  const store = getConnectionStore();
  const [state, setState] = useState<ConnectionRegistryState>(() => store.getState());

  useEffect(() => {
    setState(store.getState());
    return store.subscribe(setState);
  }, [store]);

  return [state, store];
}
