import { DropboxConnectionAuth } from './connections/dropboxAuth';
import { OneDriveConnectionAuth } from './connections/oneDriveAuth';
import { completeOAuthRedirectCallback } from './connections/oauthRedirect';
import { ConnectionCatalog } from './connections/catalog';
import { useEffect, useState } from 'preact/hooks';
import { resolveBrowserStorage } from '@/platform/browserStorage';
import {
  deletePersistedLastSyncAt,
  deleteSyncBackendBaseline,
  getFolioDB,
  purgeAccountDirectoryCache,
} from './db';
import { type DropboxKeyValueStorage, DropboxProvider } from './dropbox/DropboxProvider';
import type { OneDriveConnectionConfig } from './onedrive/config';
import type { MetadataCatalogSourceFlag } from '@/types/reader';
import type { BookSourceProvider, SyncProvider } from './providers';
import type { WebDavAuthConfig, WebDavConnectionConfig } from './webdav/types';

import { LazyOneDriveProvider, LazyWebDavProvider, webDavLabel } from './connections/providers';
import {
  createDropboxConfig,
  createWebDavConfig,
  sameDropboxMetadata,
  sameDropboxProvider,
  sameWebDavMetadata,
  sameWebDavProvider,
  sanitizeRegistryState,
} from './connections/registry';
import type {
  CloudConnectionConfig,
  ConnectionRegistryState,
  ConnectionStoreOptions,
  DropboxConnectionConfig,
  OAuthCallbackOutcome,
} from './connections/types';

export type {
  CloudConnectionConfig,
  ConnectionRegistryState,
  ConnectionStoreOptions,
  DropboxConnectionConfig,
  OAuthCallbackOutcome,
  PendingOAuthSession,
} from './connections/types';

export type { WebDavAuthConfig, WebDavConnectionConfig };

const CONNECTIONS_STORAGE_KEY = 'folio-reader-connections-v1';
async function clearSourceListings(sourceId: string) {
  await Promise.all([
    purgeAccountDirectoryCache(sourceId).catch(() => {}),
    getFolioDB()
      .then((db) => db.delete('syncCache', `__metadata_catalog_v1_${sourceId}`))
      .catch(() => {}),
  ]);
}

function defaultWebDavSourceId(connections: CloudConnectionConfig[]): string {
  return connections.some((conn) => conn.providerType === 'webdav')
    ? `webdav:${Date.now().toString(36)}`
    : 'webdav:default';
}

function replaceConnection(
  connections: CloudConnectionConfig[],
  index: number,
  next: CloudConnectionConfig
): CloudConnectionConfig[] {
  const updated = [...connections];
  if (index >= 0) updated[index] = next;
  else updated.push(next);
  return updated;
}

export class ConnectionStore {
  private readonly storage: DropboxKeyValueStorage;
  private readonly sessionStorage: DropboxKeyValueStorage;
  private readonly providerFactoryOptions: ConnectionStoreOptions['providerFactoryOptions'];
  private readonly providerCache = new Map<
    string,
    DropboxProvider | LazyWebDavProvider | LazyOneDriveProvider
  >();
  private readonly listeners = new Set<(state: ConnectionRegistryState) => void>();
  private readonly catalog = new ConnectionCatalog(
    this,
    (id) => this.getProviderInstance(id),
    () => (this.providerFactoryOptions?.now ?? Date.now)()
  );
  private readonly dropboxAuth: DropboxConnectionAuth;
  private readonly oneDriveAuth: OneDriveConnectionAuth;
  private readonly hydrationPromise: Promise<ConnectionRegistryState>;

  constructor(options: ConnectionStoreOptions = {}) {
    this.storage = options.storage ?? resolveBrowserStorage('local');
    this.sessionStorage = options.sessionStorage ?? resolveBrowserStorage('session');
    this.providerFactoryOptions = options.providerFactoryOptions;
    this.dropboxAuth = new DropboxConnectionAuth(
      this,
      this.sessionStorage,
      this.providerFactoryOptions,
      (config) => this.getOrCreateDropboxProvider(config),
      (sourceId) => this.providerCache.delete(sourceId),
      (sourceId) => this.selectDefaultSyncSource(sourceId)
    );
    this.oneDriveAuth = new OneDriveConnectionAuth(this, this.sessionStorage, (next, previous) =>
      this.saveOneDriveConnection(next, previous)
    );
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
    const existingRaw = existingIdx >= 0 ? state.connections[existingIdx] : undefined;
    const existing = existingRaw?.providerType === 'dropbox' ? existingRaw : undefined;

    const nextConfig = createDropboxConfig(input, sourceId, existing);
    const providerChanged = !existing || !sameDropboxProvider(existing, nextConfig);
    if (existing && !providerChanged && sameDropboxMetadata(existing, nextConfig)) {
      return existing;
    }

    const nextConnections = replaceConnection(state.connections, existingIdx, nextConfig);

    // Drop cached provider instance only when transport/credential/root fields changed.
    if (providerChanged) {
      this.providerCache.delete(sourceId);
    }
    this.saveState({ ...state, connections: nextConnections });
    return nextConfig;
  }

  upsertWebDavConnection(
    input: Partial<Omit<WebDavConnectionConfig, 'providerType'>> & {
      baseUrl: string;
      sourceId?: string;
    }
  ): WebDavConnectionConfig {
    const cleanedUrl = input.baseUrl.trim().replace(/\/+$/, '');
    const parsedUrl = new URL(cleanedUrl);
    const state = this.getState();
    const sourceId = input.sourceId?.trim() || defaultWebDavSourceId(state.connections);
    const existingIdx = state.connections.findIndex((c) => c.sourceId === sourceId);
    const existingRaw = existingIdx >= 0 ? state.connections[existingIdx] : undefined;
    const existing = existingRaw?.providerType === 'webdav' ? existingRaw : undefined;

    const nextConfig = createWebDavConfig(input, sourceId, cleanedUrl, parsedUrl.host, existing);
    const providerChanged = !existing || !sameWebDavProvider(existing, nextConfig);
    if (existing && !providerChanged && sameWebDavMetadata(existing, nextConfig)) {
      return existing;
    }

    const nextConnections = replaceConnection(state.connections, existingIdx, nextConfig);

    if (providerChanged) {
      this.providerCache.delete(sourceId);
    }
    if (
      existing &&
      (existing.baseUrl !== nextConfig.baseUrl ||
        existing.booksRootPath !== nextConfig.booksRootPath ||
        webDavLabel(existing) !== webDavLabel(nextConfig))
    ) {
      void clearSourceListings(sourceId);
    }
    this.saveState({ ...state, connections: nextConnections });
    return nextConfig;
  }

  async testWebDavConnection(input: {
    baseUrl: string;
    booksRootPath?: string;
    syncFolder?: string;
    auth?: WebDavAuthConfig;
  }): Promise<void> {
    const { WebDavProvider } = await import('./webdav/WebDavProvider');
    const temp = new WebDavProvider({
      baseUrl: input.baseUrl,
      booksRootPath: input.booksRootPath,
      syncFolder: input.syncFolder,
      auth: input.auth,
      fetchFn: this.providerFactoryOptions?.fetchFn,
    });
    await temp.testConnection();
  }

  async removeConnection(sourceId: string): Promise<void> {
    const provider = this.getProviderInstance(sourceId);
    if (provider) {
      await provider.logout();
      this.providerCache.delete(sourceId);
    }
    const state = this.getState();
    const nextConnections = state.connections.filter((c) => c.sourceId !== sourceId);
    const nextSyncId = state.activeSyncSourceId === sourceId ? null : state.activeSyncSourceId;
    this.saveState({ connections: nextConnections, activeSyncSourceId: nextSyncId });
    // Remove ONLY this account's stored sync baseline & local directory cache; never wipe local progressIndex or settings.
    deletePersistedLastSyncAt(sourceId);
    await Promise.all([
      deleteSyncBackendBaseline(sourceId).catch(() => {}),
      clearSourceListings(sourceId),
    ]);
  }

  private getProviderInstance(
    sourceId: string
  ): (DropboxProvider | LazyWebDavProvider | LazyOneDriveProvider) | undefined {
    const config = this.getConnection(sourceId);
    if (!config || !config.enabled) return undefined;

    if (config.providerType === 'onedrive') {
      const cached = this.providerCache.get(sourceId);
      if (cached instanceof LazyOneDriveProvider) return cached;
      const provider = new LazyOneDriveProvider(
        config,
        () => this.createPendingOneDriveAuth(config),
        this.providerFactoryOptions?.fetchFn
      );
      this.providerCache.set(sourceId, provider);
      return provider;
    }

    if (config.providerType === 'webdav') {
      const cached = this.providerCache.get(sourceId);
      if (cached instanceof LazyWebDavProvider) {
        return cached;
      }
      const proxy = new LazyWebDavProvider(config, this.providerFactoryOptions?.fetchFn);
      this.providerCache.set(sourceId, proxy);
      return proxy;
    }

    return this.getOrCreateDropboxProvider(config);
  }

  /**
   * Build (or reuse) the Dropbox provider for a config WITHOUT persisting
   * the config. Used by the pending OAuth flow so the authorize request and
   * the code exchange can run from the pending snapshot; the connection is
   * saved to the registry only after a successful exchange.
   */
  private getOrCreateDropboxProvider(config: DropboxConnectionConfig): DropboxProvider {
    const existing = this.providerCache.get(config.sourceId);
    if (existing instanceof DropboxProvider) {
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
      ...this.providerFactoryOptions,
      onTokensChanged: (tokens) => {
        const latest = this.getState();
        const idx = latest.connections.findIndex((c) => c.sourceId === config.sourceId);
        if (idx >= 0 && tokens) {
          const updated = [...latest.connections];
          const prev = updated[idx]!;
          if (prev.providerType === 'dropbox') {
            updated[idx] = {
              ...prev,
              accountId: tokens.accountId ?? prev.accountId,
              lastConnectedAt: (this.providerFactoryOptions?.now ?? Date.now)(),
            };
            this.saveState({ ...latest, connections: updated });
          }
        }
      },
    });
    this.providerCache.set(config.sourceId, provider);
    return provider;
  }

  getBookSourceProviders(): BookSourceProvider[] {
    const out: BookSourceProvider[] = [];
    for (const conn of this.getState().connections) {
      if (!conn.enabled) continue;
      const p = this.getProviderInstance(conn.sourceId);
      if (p) out.push(p);
    }
    return out;
  }

  getBookSourceProvider(sourceId: string): BookSourceProvider | undefined {
    return this.getProviderInstance(sourceId);
  }

  getSyncProvider(sourceId: string): SyncProvider | null {
    return this.getProviderInstance(sourceId) ?? null;
  }

  getActiveSyncProvider(): SyncProvider | null {
    const state = this.getState();
    if (!state.activeSyncSourceId) return null;
    return this.getProviderInstance(state.activeSyncSourceId) ?? null;
  }

  applyRemoteCloudConfig(sourceId: string, options?: { allowAutoApplySubfolder?: boolean }) {
    return this.catalog.applyRemoteCloudConfig(sourceId, options);
  }

  setMetadataCatalogEnabled(sourceId: string, enabled: boolean): Promise<void> {
    return this.catalog.setMetadataCatalogEnabled(sourceId, enabled);
  }

  applyMetadataCatalogFlags(flags: Record<string, MetadataCatalogSourceFlag> | undefined): void {
    this.catalog.applyMetadataCatalogFlags(flags);
  }

  persistCloudConfigForConnection(
    sourceId: string,
    catalogStats?: { lastIndexedAt?: number; indexedCount?: number }
  ): Promise<boolean> {
    return this.catalog.persistCloudConfigForConnection(sourceId, catalogStats);
  }

  createPendingDropboxAuth(
    options?: Parameters<DropboxConnectionAuth['createPendingDropboxAuth']>[0]
  ) {
    return this.dropboxAuth.createPendingDropboxAuth(options);
  }

  createPendingOneDriveAuth(
    options: Parameters<OneDriveConnectionAuth['createPendingOneDriveAuth']>[0]
  ) {
    return this.oneDriveAuth.createPendingOneDriveAuth(options);
  }

  updateOneDriveConnection(
    options: Parameters<OneDriveConnectionAuth['updateOneDriveConnection']>[0]
  ) {
    return this.oneDriveAuth.updateOneDriveConnection(options);
  }

  completeOAuthRedirectCallback(
    currentUrl?: string,
    replaceUrlFn?: (cleanUrl: string) => void
  ): Promise<OAuthCallbackOutcome> {
    return completeOAuthRedirectCallback(
      this.sessionStorage,
      this.dropboxAuth,
      this.oneDriveAuth,
      currentUrl,
      replaceUrlFn
    );
  }

  private selectDefaultSyncSource(sourceId: string): void {
    const latest = this.getState();
    // An unverified legacy slot can sign in to a different account. Preserve the selected backend.
    if (!latest.activeSyncSourceId) {
      this.saveState({ ...latest, activeSyncSourceId: sourceId });
    }
  }

  private async saveOneDriveConnection(
    next: OneDriveConnectionConfig,
    previous?: OneDriveConnectionConfig
  ) {
    const { sourceId } = next;
    if (
      previous &&
      (previous.booksRoot !== next.booksRoot || previous.booksSubfolder !== next.booksSubfolder)
    ) {
      await purgeAccountDirectoryCache(sourceId);
      if (!this.getConnection(sourceId)) throw new Error('OneDrive connection was removed');
    }
    const state = this.getState();
    const found = state.connections.some((conn) => conn.sourceId === sourceId);
    this.providerCache.delete(sourceId);
    this.saveState({
      ...state,
      connections: found
        ? state.connections.map((conn) => (conn.sourceId === sourceId ? next : conn))
        : [...state.connections, next],
    });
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
