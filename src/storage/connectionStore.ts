import { useEffect, useState } from 'preact/hooks';
import { getAppRouteHash } from '../router/hashRouter';
import {
  computeCatalogSourceKey,
  parseCloudConfigJson,
  serializeCloudConfigJson,
} from './cloudConfig';
import {
  deletePersistedLastSyncAt,
  deleteSyncBackendBaseline,
  getFolioDB,
  purgeAccountDirectoryCache,
} from './db';
import {
  computeRuntimeRedirectUri,
  DEFAULT_DROPBOX_APP_KEY,
  type DropboxKeyValueStorage,
  DropboxProvider,
  type DropboxProviderOptions,
} from './dropbox/DropboxProvider';
import {
  getOneDriveAuthErrorCodes,
  isOneDriveClientId,
  type OneDriveBooksRoot,
  type OneDriveConnectionConfig,
} from './onedrive/config';
import type { OneDriveProvider } from './onedrive/OneDriveProvider';
import { normalizeRelativePosixPath, webDavAccountLabel } from './providers';
import { loadSyncedSettings, recordMetadataCatalogSourceFlag } from './settingsStore';
import type { MetadataCatalogSourceFlag } from '@/types/reader';
import type {
  BookSourceProvider,
  CatalogSourceIdentity,
  CloudFileEntry,
  RangeDownloadOptions,
  RangeDownloadResponse,
  SyncFileMeta,
  SyncProvider,
} from './providers';
import type { WebDavProvider } from './webdav/WebDavProvider';
import type { WebDavAuthConfig, WebDavConnectionConfig } from './webdav/types';

export type { WebDavAuthConfig, WebDavConnectionConfig };

const CONNECTIONS_STORAGE_KEY = 'folio-reader-connections-v1';
const PENDING_OAUTH_STORAGE_KEY = 'folio-reader:oauth:pending';
const PENDING_ONEDRIVE_KEY = 'folio-reader:onedrive:pending';
const ONEDRIVE_LOGIN_TIMEOUT = 30 * 60_000;

interface PendingOneDriveLogin {
  sourceId?: string;
  clientId: string;
  booksSubfolder: string;
  startedAt: number;
  booksRoot?: OneDriveBooksRoot;
  canWriteBooks?: boolean;
  displayName?: string;
  returnHash?: string;
}

export interface DropboxConnectionConfig {
  sourceId: string;
  providerType: 'dropbox';
  displayName: string;
  appKey: string;
  booksSubfolder: string;
  syncFolder: string;
  accountId?: string;
  accountLabel?: string;
  enabled: boolean;
  metadataCatalogEnabled?: boolean;
  lastConnectedAt?: number;
}

export type CloudConnectionConfig =
  | DropboxConnectionConfig
  | WebDavConnectionConfig
  | OneDriveConnectionConfig;

export interface ConnectionRegistryState {
  connections: CloudConnectionConfig[];
  activeSyncSourceId: string | null;
}

export interface PendingOAuthSession {
  sourceId: string;
  providerType: 'dropbox';
  createdAt: number;
  applyRemoteConfigIfEmpty?: boolean;
  /**
   * Config snapshot captured when the authorize request is created. The
   * connection is persisted only after the redirect callback exchanges the
   * code successfully — an aborted/blocked sign-in must not leave a zombie
   * entry in the connection list.
   */
  appKey?: string;
  displayName?: string;
  booksSubfolder?: string;
  isNewConnection?: boolean;
  state?: string;
  returnHash?: string;
}

export interface OAuthCallbackOutcome {
  handled: boolean;
  sourceId?: string;
  appliedCloudConfigSubfolder?: string;
  providerType?: 'onedrive' | 'dropbox';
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
    const candidate = kind === 'session' ? globalThis.sessionStorage : globalThis.localStorage;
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

function sanitizeWebDavAuth(raw: unknown): WebDavAuthConfig {
  if (!raw || typeof raw !== 'object') return { type: 'none' };
  const obj = raw as Record<string, unknown>;
  if (obj.type === 'basic') {
    return {
      type: 'basic',
      username: typeof obj.username === 'string' ? obj.username : '',
      password: typeof obj.password === 'string' ? obj.password : '',
    };
  }
  if (obj.type === 'bearer') {
    return {
      type: 'bearer',
      token: typeof obj.token === 'string' ? obj.token : '',
    };
  }
  return { type: 'none' };
}

function webDavLabel({ baseUrl, auth }: WebDavConnectionConfig) {
  return webDavAccountLabel(baseUrl, auth.type === 'basic' ? auth.username : '');
}

async function clearSourceListings(sourceId: string) {
  await Promise.all([
    purgeAccountDirectoryCache(sourceId).catch(() => {}),
    getFolioDB()
      .then((db) => db.delete('syncCache', `__metadata_catalog_v1_${sourceId}`))
      .catch(() => {}),
  ]);
}

class LazyWebDavProvider implements BookSourceProvider, SyncProvider {
  readonly sourceId: string;
  readonly providerType = 'webdav' as const;
  readonly displayName: string;

  private readonly config: WebDavConnectionConfig;
  private readonly fetchFn?: typeof fetch;
  private implPromise: Promise<WebDavProvider> | null = null;

  constructor(config: WebDavConnectionConfig, fetchFn?: typeof fetch) {
    this.config = config;
    this.sourceId = config.sourceId;
    this.displayName = config.displayName;
    this.fetchFn = fetchFn;
  }

  private async load(): Promise<WebDavProvider> {
    if (!this.implPromise) {
      this.implPromise = import('./webdav/WebDavProvider').then(
        ({ WebDavProvider }) =>
          new WebDavProvider({
            sourceId: this.config.sourceId,
            displayName: this.config.displayName,
            baseUrl: this.config.baseUrl,
            booksRootPath: this.config.booksRootPath,
            syncFolder: this.config.syncFolder,
            auth: this.config.auth,
            readOnly: Boolean(this.config.readOnly),
            fetchFn: this.fetchFn,
          })
      );
    }
    return this.implPromise;
  }

  get canWrite(): boolean {
    return !this.config.readOnly;
  }

  getAccountLabel(): string | undefined {
    return webDavLabel(this.config);
  }

  getCatalogSourceIdentity(): CatalogSourceIdentity {
    return {
      providerType: this.providerType,
      accountIdOrUrl: this.config.baseUrl.trim().replace(/\/+$/, ''),
      booksSubfolder: this.config.booksRootPath,
    };
  }

  async isAuthenticated(): Promise<boolean> {
    return Boolean(this.config.baseUrl.trim());
  }

  async authenticate(): Promise<void> {
    const impl = await this.load();
    await impl.authenticate();
  }

  async logout(): Promise<void> {
    if (this.implPromise) {
      const impl = await this.implPromise;
      await impl.logout();
      this.implPromise = null;
    }
  }

  async listDirectory(relativePath: string): Promise<CloudFileEntry[]> {
    const impl = await this.load();
    return impl.listDirectory(relativePath);
  }

  async getFileMeta(relativePath: string): Promise<CloudFileEntry | null> {
    const impl = await this.load();
    return impl.getFileMeta(relativePath);
  }

  async downloadFileStream(
    relativePath: string,
    signal?: AbortSignal
  ): Promise<ReadableStream<Uint8Array>> {
    const impl = await this.load();
    return impl.downloadFileStream(relativePath, signal);
  }

  async downloadFileRange(
    relativePath: string,
    options?: RangeDownloadOptions
  ): Promise<RangeDownloadResponse> {
    const impl = await this.load();
    return impl.downloadFileRange(relativePath, options);
  }

  async createFolder(parentPath: string, folderName: string): Promise<void> {
    const impl = await this.load();
    await impl.createFolder(parentPath, folderName);
  }

  async uploadFile(
    parentPath: string,
    file: File,
    onProgress?: (loaded: number, total: number) => void,
    signal?: AbortSignal
  ): Promise<void> {
    const impl = await this.load();
    await impl.uploadFile(parentPath, file, onProgress, signal);
  }

  async renameEntry(entryPath: string, newName: string, isFolder: boolean): Promise<void> {
    const impl = await this.load();
    await impl.renameEntry(entryPath, newName, isFolder);
  }

  async deleteEntry(entryPath: string, isFolder: boolean): Promise<void> {
    const impl = await this.load();
    await impl.deleteEntry(entryPath, isFolder);
  }

  async readCloudConfigFile(): Promise<Uint8Array | null> {
    const impl = await this.load();
    return impl.readCloudConfigFile();
  }

  async writeCloudConfigFile(data: Uint8Array): Promise<void> {
    const impl = await this.load();
    await impl.writeCloudConfigFile(data);
  }

  async readSyncFile(relativePath: string): Promise<Uint8Array | null> {
    const impl = await this.load();
    return impl.readSyncFile(relativePath);
  }

  async readVersionedSyncFile(path: string) {
    const impl = await this.load();
    return impl.readVersionedSyncFile(path);
  }

  async writeVersionedSyncFile(
    path: string,
    data: Uint8Array,
    expectedVersion: string | null,
    contentType?: string
  ): Promise<void> {
    const impl = await this.load();
    await impl.writeVersionedSyncFile(path, data, expectedVersion, contentType);
  }

  async getSyncFileMeta(relativePath: string): Promise<SyncFileMeta | null> {
    const impl = await this.load();
    return impl.getSyncFileMeta(relativePath);
  }

  async writeSyncFile(relativePath: string, data: Uint8Array, contentType?: string): Promise<void> {
    const impl = await this.load();
    await impl.writeSyncFile(relativePath, data, contentType);
  }

  async deleteSyncFile(relativePath: string): Promise<void> {
    const impl = await this.load();
    await impl.deleteSyncFile(relativePath);
  }
}

class LazyOneDriveProvider implements BookSourceProvider, SyncProvider {
  readonly providerType = 'onedrive';
  get canWrite() {
    return this.config.booksRoot === 'app' || this.config.canWriteBooks === true;
  }
  private impl?: Promise<OneDriveProvider>;

  constructor(
    private readonly config: OneDriveConnectionConfig,
    private readonly authorize: () => Promise<void>,
    private readonly fetchFn?: typeof fetch
  ) {}

  get sourceId() {
    return this.config.sourceId;
  }
  get displayName() {
    return this.config.displayName;
  }
  getAccountLabel() {
    return this.config.accountId;
  }

  private load() {
    return (this.impl ??= import('./onedrive/OneDriveProvider').then(
      ({ OneDriveProvider }) =>
        new OneDriveProvider({
          ...this.config,
          fetchFn: this.fetchFn,
          isAuthenticated: () => this.isAuthenticated(),
          authenticate: () => this.authenticate(),
          logout: () => this.logout(),
          canWrite: this.canWrite,
          getAccessToken: (forceRefresh) => this.getAccessToken(forceRefresh),
        })
    ));
  }

  private async getAccessToken(forceRefresh = false) {
    const { getOneDriveToken } = await import('./onedrive/oneDriveAuth');
    return getOneDriveToken(
      this.config.clientId,
      computeRuntimeRedirectUri(),
      this.config.accountId,
      {
        booksRoot: this.config.booksRoot ?? 'drive',
        canWriteBooks: this.config.canWriteBooks === true,
        forceRefresh,
      }
    );
  }

  async isAuthenticated() {
    try {
      await this.getAccessToken();
      return true;
    } catch {
      return false;
    }
  }

  authenticate() {
    return this.authorize();
  }

  async logout() {
    const { clearOneDriveAccount } = await import('./onedrive/oneDriveAuth');
    await clearOneDriveAccount(
      this.config.clientId,
      computeRuntimeRedirectUri(),
      this.config.accountId
    );
  }

  async listDirectory(path: string) {
    return (await this.load()).listDirectory(path);
  }
  async getFileMeta(path: string) {
    return (await this.load()).getFileMeta(path);
  }
  async downloadFileStream(path: string, signal?: AbortSignal) {
    return (await this.load()).downloadFileStream(path, signal);
  }
  async downloadFileRange(path: string, options?: RangeDownloadOptions) {
    return (await this.load()).downloadFileRange(path, options);
  }

  async createFolder(path: string, name: string) {
    return (await this.load()).createFolder(path, name);
  }
  async uploadFile(
    path: string,
    file: File,
    onProgress?: (loaded: number, total: number) => void,
    signal?: AbortSignal
  ) {
    return (await this.load()).uploadFile(path, file, onProgress, signal);
  }
  async renameEntry(path: string, name: string, isFolder: boolean) {
    return (await this.load()).renameEntry(path, name, isFolder);
  }
  async deleteEntry(path: string, isFolder: boolean) {
    return (await this.load()).deleteEntry(path, isFolder);
  }

  async readSyncFile(path: string) {
    return (await this.load()).readSyncFile(path);
  }
  async createSyncFile(path: string, data: Uint8Array, contentType?: string) {
    return (await this.load()).createSyncFile(path, data, contentType);
  }
  async writeSyncFile(path: string, data: Uint8Array, contentType?: string) {
    return (await this.load()).writeSyncFile(path, data, contentType);
  }
  async deleteSyncFile(path: string) {
    return (await this.load()).deleteSyncFile(path);
  }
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
      const sourceId =
        typeof item.sourceId === 'string' && item.sourceId.trim() ? item.sourceId.trim() : '';
      if (!sourceId) continue;

      if (item.providerType === 'dropbox') {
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
          accountId:
            typeof item.accountId === 'string' ? item.accountId.trim() || undefined : undefined,
          enabled: item.enabled !== false,
          metadataCatalogEnabled: Boolean(item.metadataCatalogEnabled),
          lastConnectedAt:
            typeof item.lastConnectedAt === 'number' ? item.lastConnectedAt : undefined,
        });
      } else if (item.providerType === 'onedrive') {
        if (
          typeof item.clientId !== 'string' ||
          !isOneDriveClientId(item.clientId) ||
          typeof item.accountId !== 'string' ||
          !item.accountId
        )
          continue;
        const booksSubfolder =
          typeof item.booksSubfolder === 'string'
            ? normalizeRelativePosixPath(item.booksSubfolder)
            : '';
        connections.push({
          sourceId,
          providerType: 'onedrive',
          displayName:
            typeof item.displayName === 'string' && item.displayName.trim()
              ? item.displayName.trim()
              : booksSubfolder
                ? `OneDrive (${booksSubfolder})`
                : 'OneDrive',
          clientId: item.clientId.toLowerCase(),
          accountId: item.accountId,
          booksRoot: item.booksRoot === 'app' ? 'app' : 'drive',
          canWriteBooks: item.booksRoot !== 'app' && item.canWriteBooks === true,
          booksSubfolder,
          enabled: item.enabled !== false,
          metadataCatalogEnabled: Boolean(item.metadataCatalogEnabled),
        });
      } else if (item.providerType === 'webdav') {
        const rawBaseUrl =
          typeof item.baseUrl === 'string' ? item.baseUrl.trim().replace(/\/+$/, '') : '';
        if (!rawBaseUrl) continue;
        connections.push({
          sourceId,
          providerType: 'webdav',
          displayName:
            typeof item.displayName === 'string' && item.displayName.trim()
              ? item.displayName.trim()
              : 'WebDAV',
          baseUrl: rawBaseUrl,
          booksRootPath: typeof item.booksRootPath === 'string' ? item.booksRootPath : '',
          syncFolder:
            typeof item.syncFolder === 'string' && item.syncFolder.trim()
              ? item.syncFolder.trim()
              : '.cloudreader',
          auth: sanitizeWebDavAuth(item.auth),
          enabled: item.enabled !== false,
          ...(item.readOnly ? { readOnly: true } : {}),
          metadataCatalogEnabled: Boolean(item.metadataCatalogEnabled),
          lastConnectedAt:
            typeof item.lastConnectedAt === 'number' ? item.lastConnectedAt : undefined,
        });
      }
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
  private readonly providerCache = new Map<
    string,
    DropboxProvider | LazyWebDavProvider | LazyOneDriveProvider
  >();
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
    const existingRaw = existingIdx >= 0 ? state.connections[existingIdx] : undefined;
    const existing = existingRaw?.providerType === 'dropbox' ? existingRaw : undefined;

    const nextConfig: DropboxConnectionConfig = {
      sourceId,
      providerType: 'dropbox',
      displayName: input.displayName?.trim() || existing?.displayName || 'Dropbox',
      appKey: (input.appKey ?? existing?.appKey ?? DEFAULT_DROPBOX_APP_KEY).trim(),
      booksSubfolder: input.booksSubfolder ?? existing?.booksSubfolder ?? '',
      syncFolder: input.syncFolder?.trim() || existing?.syncFolder || '.cloudreader',
      accountId: input.accountId?.trim() || existing?.accountId,
      accountLabel: input.accountLabel?.trim() || existing?.accountLabel,
      enabled: input.enabled ?? existing?.enabled ?? true,
      metadataCatalogEnabled:
        input.metadataCatalogEnabled ?? existing?.metadataCatalogEnabled ?? false,
      lastConnectedAt: input.lastConnectedAt ?? existing?.lastConnectedAt,
    };

    if (
      existing &&
      existing.displayName === nextConfig.displayName &&
      existing.appKey === nextConfig.appKey &&
      existing.booksSubfolder === nextConfig.booksSubfolder &&
      existing.syncFolder === nextConfig.syncFolder &&
      existing.accountId === nextConfig.accountId &&
      existing.accountLabel === nextConfig.accountLabel &&
      existing.enabled === nextConfig.enabled &&
      Boolean(existing.metadataCatalogEnabled) === Boolean(nextConfig.metadataCatalogEnabled) &&
      existing.lastConnectedAt === nextConfig.lastConnectedAt
    ) {
      return existing;
    }

    const providerChanged =
      !existing ||
      existing.displayName !== nextConfig.displayName ||
      existing.appKey !== nextConfig.appKey ||
      existing.booksSubfolder !== nextConfig.booksSubfolder ||
      existing.syncFolder !== nextConfig.syncFolder ||
      existing.accountLabel !== nextConfig.accountLabel ||
      existing.enabled !== nextConfig.enabled;

    const nextConnections = [...state.connections];
    if (existingIdx >= 0) {
      nextConnections[existingIdx] = nextConfig;
    } else {
      nextConnections.push(nextConfig);
    }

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
    const existingWebdavCount = state.connections.filter((c) => c.providerType === 'webdav').length;
    const sourceId =
      input.sourceId?.trim() ||
      (existingWebdavCount === 0 ? 'webdav:default' : `webdav:${Date.now().toString(36)}`);
    const existingIdx = state.connections.findIndex((c) => c.sourceId === sourceId);
    const existingRaw = existingIdx >= 0 ? state.connections[existingIdx] : undefined;
    const existing = existingRaw?.providerType === 'webdav' ? existingRaw : undefined;

    const nextConfig: WebDavConnectionConfig = {
      sourceId,
      providerType: 'webdav',
      displayName: input.displayName?.trim() || existing?.displayName || parsedUrl.host || 'WebDAV',
      baseUrl: cleanedUrl,
      booksRootPath: input.booksRootPath ?? existing?.booksRootPath ?? '',
      syncFolder: input.syncFolder?.trim() || existing?.syncFolder || '.cloudreader',
      auth: input.auth ?? existing?.auth ?? { type: 'none' },
      enabled: input.enabled ?? existing?.enabled ?? true,
      ...((input.readOnly ?? existing?.readOnly) ? { readOnly: true } : {}),
      metadataCatalogEnabled:
        input.metadataCatalogEnabled ?? existing?.metadataCatalogEnabled ?? false,
      lastConnectedAt: input.lastConnectedAt ?? existing?.lastConnectedAt,
    };

    if (
      existing &&
      existing.displayName === nextConfig.displayName &&
      existing.baseUrl === nextConfig.baseUrl &&
      existing.booksRootPath === nextConfig.booksRootPath &&
      existing.syncFolder === nextConfig.syncFolder &&
      existing.enabled === nextConfig.enabled &&
      Boolean(existing.readOnly) === Boolean(nextConfig.readOnly) &&
      Boolean(existing.metadataCatalogEnabled) === Boolean(nextConfig.metadataCatalogEnabled) &&
      existing.lastConnectedAt === nextConfig.lastConnectedAt &&
      JSON.stringify(existing.auth) === JSON.stringify(nextConfig.auth)
    ) {
      return existing;
    }

    const providerChanged =
      !existing ||
      existing.displayName !== nextConfig.displayName ||
      existing.baseUrl !== nextConfig.baseUrl ||
      existing.booksRootPath !== nextConfig.booksRootPath ||
      existing.syncFolder !== nextConfig.syncFolder ||
      existing.enabled !== nextConfig.enabled ||
      Boolean(existing.readOnly) !== Boolean(nextConfig.readOnly) ||
      JSON.stringify(existing.auth) !== JSON.stringify(nextConfig.auth);

    const nextConnections = [...state.connections];
    if (existingIdx >= 0) {
      nextConnections[existingIdx] = nextConfig;
    } else {
      nextConnections.push(nextConfig);
    }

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

  async applyRemoteCloudConfig(
    sourceId: string,
    options?: { allowAutoApplySubfolder?: boolean }
  ): Promise<{
    found: boolean;
    appliedSubfolder?: string;
    remoteConfig?: ReturnType<typeof parseCloudConfigJson>;
  }> {
    const provider = this.getBookSourceProvider(sourceId);
    if (!provider?.readCloudConfigFile) {
      return { found: false };
    }
    try {
      const raw = await provider.readCloudConfigFile();
      const remoteCfg = parseCloudConfigJson(raw);
      const conn = this.getConnection(sourceId);
      if (!remoteCfg || !conn || this.getBookSourceProvider(sourceId) !== provider) {
        return { found: false };
      }

      let appliedSubfolder: string | undefined;
      if (conn.providerType === 'dropbox') {
        const shouldApplySub =
          Boolean(options?.allowAutoApplySubfolder) &&
          !conn.booksSubfolder.trim() &&
          Boolean(remoteCfg.booksSubfolder);
        const nextSub = shouldApplySub ? remoteCfg.booksSubfolder : conn.booksSubfolder;
        const nextDisplayName = shouldApplySub ? `Dropbox (${nextSub})` : conn.displayName;
        const nextCatalogEnabled = this.resolveCatalogFlagFromRemoteConfig(
          sourceId,
          nextSub,
          Boolean(conn.metadataCatalogEnabled),
          remoteCfg
        );
        if (shouldApplySub) {
          appliedSubfolder = remoteCfg.booksSubfolder;
        }
        if (
          shouldApplySub ||
          nextDisplayName !== conn.displayName ||
          Boolean(conn.metadataCatalogEnabled) !== nextCatalogEnabled
        ) {
          this.upsertDropboxConnection({
            sourceId: conn.sourceId,
            booksSubfolder: nextSub,
            displayName: nextDisplayName,
            metadataCatalogEnabled: nextCatalogEnabled,
          });
        }
      } else if (conn.providerType === 'webdav') {
        const shouldApplySub =
          Boolean(options?.allowAutoApplySubfolder) &&
          !conn.booksRootPath.trim() &&
          Boolean(remoteCfg.booksSubfolder);
        const nextRoot = shouldApplySub ? remoteCfg.booksSubfolder : conn.booksRootPath;
        const nextCatalogEnabled = this.resolveCatalogFlagFromRemoteConfig(
          sourceId,
          nextRoot,
          Boolean(conn.metadataCatalogEnabled),
          remoteCfg
        );
        if (shouldApplySub) {
          appliedSubfolder = remoteCfg.booksSubfolder;
        }
        if (shouldApplySub || Boolean(conn.metadataCatalogEnabled) !== nextCatalogEnabled) {
          this.upsertWebDavConnection({
            sourceId: conn.sourceId,
            baseUrl: conn.baseUrl,
            booksRootPath: nextRoot,
            metadataCatalogEnabled: nextCatalogEnabled,
          });
        }
      }
      return { found: true, appliedSubfolder, remoteConfig: remoteCfg };
    } catch {
      return { found: false };
    }
  }

  /** Stable cross-device catalog key for a connection (same identity the catalog sync paths use). */
  private catalogSourceKeyForConnection(sourceId: string, booksSubfolder?: string): string | null {
    const provider = this.getProviderInstance(sourceId);
    if (!provider) return null;
    try {
      const identity: CatalogSourceIdentity =
        typeof (provider as BookSourceProvider).getCatalogSourceIdentity === 'function'
          ? (provider as BookSourceProvider).getCatalogSourceIdentity!()
          : {
              providerType: provider.providerType,
              accountIdOrUrl: provider.getAccountLabel?.() || provider.sourceId,
              booksSubfolder: '',
            };
      return computeCatalogSourceKey({
        ...identity,
        booksSubfolder: booksSubfolder ?? identity.booksSubfolder,
      });
    } catch {
      return null;
    }
  }

  private resolveCatalogFlagFromRemoteConfig(
    sourceId: string,
    booksSubfolder: string,
    currentEnabled: boolean,
    remote: NonNullable<ReturnType<typeof parseCloudConfigJson>>
  ): boolean {
    const key = this.catalogSourceKeyForConnection(sourceId, booksSubfolder);
    if (!key) return currentEnabled;

    const existing = loadSyncedSettings().metadataCatalogSources?.[key];
    const configKey = this.catalogSourceKeyForConnection(sourceId, remote.booksSubfolder);
    const remoteUpdatedAt = Math.max(0, Math.floor(remote.updatedAt));
    if (key !== configKey || (existing && existing.updatedAt >= remoteUpdatedAt)) {
      return existing?.enabled ?? currentEnabled;
    }

    const enabled = remote.metadataCatalog.enabled;
    if (existing || enabled !== currentEnabled) {
      recordMetadataCatalogSourceFlag(key, enabled, remoteUpdatedAt);
    }
    return enabled;
  }

  /**
   * Toggle the extended metadata catalog for one connection: applies the
   * flag locally, records it in synced settings (so the status reaches
   * other devices through the active SyncProvider on the next settings
   * sync), and persists the source's own cloud-config as before.
   */
  async setMetadataCatalogEnabled(sourceId: string, enabled: boolean): Promise<void> {
    const conn = this.getConnection(sourceId);
    if (!conn) return;
    if (conn.providerType === 'webdav') {
      this.upsertWebDavConnection({
        sourceId,
        baseUrl: conn.baseUrl,
        metadataCatalogEnabled: enabled,
      });
    } else if (conn.providerType === 'dropbox') {
      this.upsertDropboxConnection({ sourceId, metadataCatalogEnabled: enabled });
    } else {
      const outcome = await this.updateOneDriveConnection({
        sourceId,
        booksRoot: conn.booksRoot ?? 'drive',
        booksSubfolder: conn.booksSubfolder,
        canWriteBooks: conn.canWriteBooks === true,
        metadataCatalogEnabled: enabled,
      });
      if (outcome !== 'saved') return;
    }
    const key = this.catalogSourceKeyForConnection(sourceId);
    if (key) {
      recordMetadataCatalogSourceFlag(
        key,
        enabled,
        (this.providerFactoryOptions?.now ?? Date.now)()
      );
    }
    void this.persistCloudConfigForConnection(sourceId);
  }

  /**
   * Applies metadata-catalog enable flags carried by synced settings to
   * matching local connections. Invoked after settings pulls and at startup,
   * so a toggle made on any device enables (or disables) the catalog on
   * every device sharing the same sync backend — no need to open that
   * source's cloud browser or its cloud-config first.
   */
  applyMetadataCatalogFlags(flags: Record<string, MetadataCatalogSourceFlag> | undefined): void {
    if (!flags) return;
    for (const conn of [...this.getState().connections]) {
      const key = this.catalogSourceKeyForConnection(conn.sourceId);
      if (!key) continue;
      const entry = flags[key];
      if (!entry || Boolean(conn.metadataCatalogEnabled) === entry.enabled) continue;
      if (conn.providerType === 'webdav') {
        this.upsertWebDavConnection({
          sourceId: conn.sourceId,
          baseUrl: conn.baseUrl,
          metadataCatalogEnabled: entry.enabled,
        });
      } else if (conn.providerType === 'dropbox') {
        this.upsertDropboxConnection({
          sourceId: conn.sourceId,
          metadataCatalogEnabled: entry.enabled,
        });
      } else {
        void this.updateOneDriveConnection({
          sourceId: conn.sourceId,
          booksRoot: conn.booksRoot ?? 'drive',
          booksSubfolder: conn.booksSubfolder,
          canWriteBooks: conn.canWriteBooks === true,
          metadataCatalogEnabled: entry.enabled,
        }).catch(() => {
          /* Applied again on the next settings pull. */
        });
      }
      void this.persistCloudConfigForConnection(conn.sourceId);
    }
  }

  /**
   * Persists `cloud-config.json` to the provider (never moving/renaming cloud folders
   * and silently skipping read-only shares).
   */
  async persistCloudConfigForConnection(
    sourceId: string,
    catalogStats?: { lastIndexedAt?: number; indexedCount?: number }
  ): Promise<boolean> {
    const conn = this.getConnection(sourceId);
    const provider = this.getBookSourceProvider(sourceId);
    if (
      !conn ||
      conn.providerType === 'onedrive' ||
      (conn.providerType === 'webdav' && conn.readOnly) ||
      provider?.canWrite === false ||
      !provider?.writeCloudConfigFile
    ) {
      return false;
    }
    try {
      const bytes = serializeCloudConfigJson({
        schemaVersion: 1,
        booksSubfolder: conn.providerType === 'dropbox' ? conn.booksSubfolder : conn.booksRootPath,
        metadataCatalog: {
          enabled: Boolean(conn.metadataCatalogEnabled),
          ...(catalogStats?.lastIndexedAt !== undefined
            ? { lastIndexedAt: catalogStats.lastIndexedAt }
            : {}),
          ...(catalogStats?.indexedCount !== undefined
            ? { indexedCount: catalogStats.indexedCount }
            : {}),
        },
        updatedAt: (this.providerFactoryOptions?.now ?? Date.now)(),
      });
      await provider.writeCloudConfigFile(bytes);
      return true;
    } catch {
      // Read-only shares or offline clouds silently skip remote config write.
      return false;
    }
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
    const applyRemoteConfigIfEmpty = !options?.booksSubfolder?.trim();
    const sourceId = options?.sourceId?.trim() || 'dropbox:default';
    const existingRaw = this.getConnection(sourceId);
    const existing = existingRaw?.providerType === 'dropbox' ? existingRaw : undefined;
    // Snapshot the intended config into the pending session WITHOUT saving
    // it to the registry (mirrors the OneDrive flow): if the redirect is
    // blocked or the sign-in is abandoned, no zombie connection is left in
    // the list. The callback persists it after a successful code exchange.
    const cfg: DropboxConnectionConfig = {
      sourceId,
      providerType: 'dropbox',
      displayName: options?.displayName?.trim() || existing?.displayName || 'Dropbox',
      appKey: options?.appKey?.trim() || existing?.appKey?.trim() || DEFAULT_DROPBOX_APP_KEY,
      booksSubfolder: options?.booksSubfolder ?? existing?.booksSubfolder ?? '',
      syncFolder: existing?.syncFolder || '.cloudreader',
      enabled: true,
      metadataCatalogEnabled: existing?.metadataCatalogEnabled ?? false,
      lastConnectedAt: existing?.lastConnectedAt,
    };
    const provider = new DropboxProvider({
      sourceId,
      appKey: cfg.appKey,
      ...this.providerFactoryOptions,
    });

    const pending: PendingOAuthSession = {
      sourceId: cfg.sourceId,
      providerType: 'dropbox',
      createdAt: (this.providerFactoryOptions?.now ?? Date.now)(),
      applyRemoteConfigIfEmpty,
      appKey: cfg.appKey,
      displayName: cfg.displayName,
      booksSubfolder: cfg.booksSubfolder,
      isNewConnection: !existing,
      returnHash: typeof window !== 'undefined' ? getAppRouteHash(window.location.hash) : undefined,
    };

    try {
      const req = await provider.createAuthorizationRequest(
        options?.redirectUri ?? computeRuntimeRedirectUri()
      );
      this.sessionStorage.removeItem(PENDING_ONEDRIVE_KEY);
      this.sessionStorage.setItem(
        PENDING_OAUTH_STORAGE_KEY,
        JSON.stringify({ ...pending, state: req.state })
      );
      return {
        ...req,
        sourceId: cfg.sourceId,
      };
    } catch (error) {
      this.sessionStorage.removeItem(PENDING_OAUTH_STORAGE_KEY);
      throw error;
    }
  }

  async createPendingOneDriveAuth({
    clientId,
    booksSubfolder,
    sourceId,
    booksRoot,
    canWriteBooks,
    displayName,
  }: {
    clientId: string;
    booksSubfolder: string;
    sourceId?: string;
    booksRoot?: OneDriveBooksRoot;
    canWriteBooks?: boolean;
    displayName?: string;
  }): Promise<void> {
    const existing = sourceId ? this.getConnection(sourceId) : undefined;
    if (sourceId && existing?.providerType !== 'onedrive')
      throw new Error('OneDrive connection not found');
    const current = existing?.providerType === 'onedrive' ? existing : undefined;
    const root = booksRoot ?? current?.booksRoot ?? (current ? 'drive' : 'app');
    const trimmedName = displayName?.trim();
    return this.startOneDriveAuthorization(
      {
        clientId: current?.clientId ?? clientId,
        sourceId,
        booksRoot: root,
        booksSubfolder: current?.booksSubfolder ?? normalizeRelativePosixPath(booksSubfolder),
        canWriteBooks: root === 'drive' && (canWriteBooks ?? current?.canWriteBooks ?? false),
        displayName: trimmedName ? trimmedName : current?.displayName,
        startedAt: Date.now(),
      },
      current?.accountId
    );
  }

  async updateOneDriveConnection({
    sourceId,
    booksRoot,
    booksSubfolder,
    canWriteBooks,
    metadataCatalogEnabled,
    clientId,
    displayName,
  }: {
    sourceId: string;
    booksRoot: OneDriveBooksRoot;
    booksSubfolder: string;
    canWriteBooks: boolean;
    metadataCatalogEnabled?: boolean;
    clientId?: string;
    displayName?: string;
  }): Promise<'saved' | 'redirecting'> {
    const existing = this.getConnection(sourceId);
    if (existing?.providerType !== 'onedrive') throw new Error('OneDrive connection not found');
    const trimmedName = displayName?.trim();
    const next = {
      ...existing,
      displayName: trimmedName ? trimmedName : existing.displayName,
      booksRoot,
      booksSubfolder: normalizeRelativePosixPath(booksSubfolder),
      canWriteBooks: booksRoot === 'drive' && canWriteBooks,
      ...(metadataCatalogEnabled !== undefined ? { metadataCatalogEnabled } : {}),
    };
    const nextClientId = clientId?.trim().toLowerCase();
    if (nextClientId && nextClientId !== existing.clientId.toLowerCase()) {
      // A different app registration needs a fresh sign-in under that app.
      await this.startOneDriveAuthorization(
        {
          clientId: nextClientId,
          sourceId,
          booksRoot,
          booksSubfolder: next.booksSubfolder,
          canWriteBooks: next.canWriteBooks,
          displayName: next.displayName,
          startedAt: Date.now(),
        },
        existing.accountId
      );
      return 'redirecting';
    }
    const needsConsent =
      booksRoot === 'drive' &&
      (existing.booksRoot === 'app' || (next.canWriteBooks && !existing.canWriteBooks));
    if (needsConsent) {
      await this.startOneDriveAuthorization(
        {
          clientId: next.clientId,
          sourceId,
          booksRoot,
          booksSubfolder: next.booksSubfolder,
          canWriteBooks: next.canWriteBooks,
          displayName: next.displayName,
          startedAt: Date.now(),
        },
        existing.accountId
      );
      return 'redirecting';
    }
    await this.saveOneDriveConnection(next, existing);
    return 'saved';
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

  private async startOneDriveAuthorization(
    pending: PendingOneDriveLogin,
    accountId?: string
  ): Promise<void> {
    const key = pending.clientId.trim().toLowerCase();
    if (!isOneDriveClientId(key)) throw new Error('Invalid Microsoft application client ID');
    pending.clientId = key;
    pending.returnHash =
      typeof window !== 'undefined' ? getAppRouteHash(window.location.hash) : undefined;
    const { startOneDriveLogin } = await import('./onedrive/oneDriveAuth');
    this.sessionStorage.removeItem(PENDING_OAUTH_STORAGE_KEY);
    this.sessionStorage.setItem(PENDING_ONEDRIVE_KEY, JSON.stringify(pending));
    try {
      await startOneDriveLogin(
        key,
        computeRuntimeRedirectUri(),
        accountId,
        pending.canWriteBooks,
        pending.booksRoot
      );
    } catch (error) {
      this.sessionStorage.removeItem(PENDING_ONEDRIVE_KEY);
      throw error;
    }
  }

  private readPendingOneDriveLogin(raw: string): PendingOneDriveLogin | null {
    try {
      const pending = JSON.parse(raw) as PendingOneDriveLogin;
      const age = Date.now() - pending.startedAt;
      return isOneDriveClientId(pending.clientId) &&
        Number.isFinite(age) &&
        age >= 0 &&
        age <= ONEDRIVE_LOGIN_TIMEOUT
        ? pending
        : null;
    } catch {
      return null;
    }
  }

  private async completeOneDriveLogin(
    pending: PendingOneDriveLogin | null,
    url: URL,
    response: URLSearchParams
  ): Promise<OAuthCallbackOutcome> {
    const redirectUri = computeRuntimeRedirectUri(url.href);
    let stage = 'pending_session';
    try {
      if (!pending) throw new Error('Expired Microsoft sign-in');
      stage = 'msal_callback';
      const { finishOneDriveLogin } = await import('./onedrive/oneDriveAuth');
      const { accountId, canReadDrive, canWriteBooks } = await finishOneDriveLogin(
        pending.clientId,
        redirectUri,
        `#${response}`
      );
      const booksRoot = pending.booksRoot === 'app' ? 'app' : 'drive';
      stage = 'save_connection';
      const state = this.getState();
      const previous = pending.sourceId
        ? this.getConnection(pending.sourceId)
        : state.connections.find(
            (conn) => conn.providerType === 'onedrive' && conn.accountId === accountId
          );
      if (
        pending.sourceId &&
        (previous?.providerType !== 'onedrive' || previous.accountId !== accountId)
      ) {
        console.warn('[OneDrive] Microsoft callback rejected', {
          reason: 'account_mismatch',
          redirectUri,
        });
        return { handled: true, providerType: 'onedrive', error: 'account_mismatch' };
      }
      if (booksRoot === 'drive' && pending.canWriteBooks === true && !canWriteBooks) {
        console.warn('[OneDrive] Microsoft callback rejected', {
          reason: 'book_write_scope_not_granted',
          redirectUri,
        });
        return { handled: true, providerType: 'onedrive', error: 'write_not_granted' };
      }
      if (booksRoot === 'drive' && !canReadDrive) {
        console.warn('[OneDrive] Microsoft callback rejected', {
          reason: 'drive_read_scope_not_granted',
          redirectUri,
        });
        return { handled: true, providerType: 'onedrive', error: 'login_failed' };
      }
      const sourceId = previous?.sourceId ?? `onedrive:${accountId}`;
      const connection: OneDriveConnectionConfig = {
        sourceId,
        providerType: 'onedrive',
        displayName:
          pending.displayName?.trim() ||
          (previous?.providerType === 'onedrive' ? previous.displayName : undefined) ||
          'OneDrive',
        clientId: pending.clientId,
        booksSubfolder: pending.booksSubfolder,
        booksRoot,
        accountId,
        canWriteBooks: booksRoot === 'drive' && pending.canWriteBooks === true && canWriteBooks,
        enabled: true,
        ...(previous?.providerType === 'onedrive' && previous.metadataCatalogEnabled !== undefined
          ? { metadataCatalogEnabled: previous.metadataCatalogEnabled }
          : {}),
      };
      await this.saveOneDriveConnection(
        connection,
        previous?.providerType === 'onedrive' ? previous : undefined
      );
      return { handled: true, providerType: 'onedrive', sourceId };
    } catch (error) {
      const codes = getOneDriveAuthErrorCodes(error);
      console.warn('[OneDrive] Microsoft callback failed', { stage, redirectUri, ...codes });
      return {
        handled: true,
        providerType: 'onedrive',
        error: codes.microsoftCode ?? 'login_failed',
      };
    }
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
          applyRemoteConfigIfEmpty: Boolean(parsed.applyRemoteConfigIfEmpty),
          ...(typeof parsed.appKey === 'string' && parsed.appKey.trim()
            ? { appKey: parsed.appKey.trim() }
            : {}),
          ...(typeof parsed.displayName === 'string' && parsed.displayName.trim()
            ? { displayName: parsed.displayName.trim() }
            : {}),
          ...(typeof parsed.booksSubfolder === 'string'
            ? { booksSubfolder: parsed.booksSubfolder }
            : {}),
          ...(typeof parsed.isNewConnection === 'boolean'
            ? { isNewConnection: parsed.isNewConnection }
            : {}),
          state: typeof parsed.state === 'string' ? parsed.state : undefined,
          returnHash: getAppRouteHash(parsed.returnHash),
        };
      }
      return null;
    } catch {
      return null;
    }
  }

  /**
   * Complete an interactive OAuth callback and restore the app route on the same history entry.
   */
  async completeOAuthRedirectCallback(
    currentUrl?: string,
    replaceUrlFn?: (cleanUrl: string) => void
  ): Promise<OAuthCallbackOutcome> {
    const href =
      currentUrl ?? (typeof window !== 'undefined' ? window.location.href : 'http://localhost/');
    const parsedUrl = new URL(href);
    const fragment = new URLSearchParams(parsedUrl.hash.slice(1));
    const pendingOneDrive = this.sessionStorage.getItem(PENDING_ONEDRIVE_KEY);
    const isMicrosoftFragment =
      fragment.has('state') && (fragment.has('code') || fragment.has('error'));
    const hasCode = parsedUrl.searchParams.has('code');
    const hasError = parsedUrl.searchParams.has('error');
    if (!isMicrosoftFragment && !hasCode && !hasError) return { handled: false };

    const isOAuthQuery = parsedUrl.searchParams.has('state') && (hasCode || hasError);
    const pending = isMicrosoftFragment ? null : this.readPendingOAuth();
    const explicitHash = getAppRouteHash(parsedUrl.hash);
    const replaceCallbackUrl = (hash: string) => {
      parsedUrl.hash = hash;
      const cleanUrl = buildCleanUrlWithoutOAuthParams(parsedUrl.href);
      if (replaceUrlFn) replaceUrlFn(cleanUrl);
      else if (typeof window !== 'undefined') window.history.replaceState(null, '', cleanUrl);
    };
    if (isMicrosoftFragment || (pendingOneDrive && isOAuthQuery && !pending)) {
      // MSAL's parent window must read a silent iframe response itself.
      if (!currentUrl && typeof window !== 'undefined' && window.self !== window.top)
        return { handled: false };
      const response = isMicrosoftFragment ? fragment : parsedUrl.searchParams;
      parsedUrl.searchParams.delete('session_state');
      const login = pendingOneDrive ? this.readPendingOneDriveLogin(pendingOneDrive) : null;
      const returnHash = explicitHash ?? getAppRouteHash(login?.returnHash) ?? '#/library';
      if (pendingOneDrive) {
        this.sessionStorage.removeItem(PENDING_ONEDRIVE_KEY);
        // MSAL clears the hash while processing the response. Remove the OAuth
        // parameters first, then restore the route after MSAL has finished.
        replaceCallbackUrl('');
        const browser = !currentUrl && typeof window !== 'undefined' ? window : undefined;
        let latestRoute = returnHash;
        const rememberRoute = (event: HashChangeEvent) => {
          const hash = event.newURL ? new URL(event.newURL).hash : browser?.location.hash;
          latestRoute = getAppRouteHash(hash) ?? latestRoute;
        };
        browser?.addEventListener('hashchange', rememberRoute);
        try {
          return await this.completeOneDriveLogin(login, parsedUrl, response);
        } finally {
          browser?.removeEventListener('hashchange', rememberRoute);
          if (!getAppRouteHash(browser?.location.hash)) replaceCallbackUrl(latestRoute);
        }
      }
      replaceCallbackUrl(returnHash);
      console.warn('[OneDrive] Microsoft callback rejected', { reason: 'missing_pending_session' });
      return { handled: true, providerType: 'onedrive', error: 'login_failed' };
    }
    this.sessionStorage.removeItem(PENDING_OAUTH_STORAGE_KEY);
    const callbackState = parsedUrl.searchParams.get('state');
    const matchesPending = pending?.state === callbackState || (hasError && callbackState === null);
    const returnHash = matchesPending ? pending?.returnHash : undefined;
    replaceCallbackUrl(explicitHash ?? returnHash ?? '#/library');

    if (hasError) {
      const errCode = parsedUrl.searchParams.get('error') ?? 'oauth_error';
      const errDesc = parsedUrl.searchParams.get('error_description') ?? errCode;
      return {
        handled: true,
        sourceId: pending?.sourceId,
        error: errDesc,
      };
    }

    const targetSourceId =
      pending?.sourceId ??
      this.getState().connections.find((conn) => conn.providerType === 'dropbox')?.sourceId ??
      'dropbox:default';
    const existingRaw = this.getConnection(targetSourceId);
    const existingConn = existingRaw?.providerType === 'dropbox' ? existingRaw : undefined;
    const pendingCfg = pending?.sourceId === targetSourceId ? pending : undefined;
    // Build the provider from the pending snapshot (or the saved config for
    // reconnects / legacy callbacks) WITHOUT persisting anything yet: a new
    // connection enters the registry only after the code exchange below
    // succeeds, and a failed reconnect leaves the previous config intact.
    const cfg: DropboxConnectionConfig = {
      sourceId: targetSourceId,
      providerType: 'dropbox',
      displayName: pendingCfg?.displayName?.trim() || existingConn?.displayName || 'Dropbox',
      appKey: pendingCfg?.appKey?.trim() || existingConn?.appKey?.trim() || DEFAULT_DROPBOX_APP_KEY,
      booksSubfolder: pendingCfg?.booksSubfolder ?? existingConn?.booksSubfolder ?? '',
      syncFolder: existingConn?.syncFolder || '.cloudreader',
      enabled: true,
      metadataCatalogEnabled: existingConn?.metadataCatalogEnabled ?? false,
      lastConnectedAt: existingConn?.lastConnectedAt,
    };
    const provider = new DropboxProvider({
      sourceId: cfg.sourceId,
      appKey: cfg.appKey,
      ...this.providerFactoryOptions,
    });

    try {
      const tokens = await provider.exchangeOAuthCode(href);
      const configuredId = existingConn?.accountId;
      const tokenId = existingConn ? provider.getAccountLabel() : undefined;
      if (
        (configuredId && configuredId !== tokens.accountId) ||
        (tokenId && tokenId !== tokens.accountId)
      ) {
        return {
          handled: true,
          providerType: 'dropbox',
          sourceId: targetSourceId,
          error: 'account_mismatch',
        };
      }

      const knownConnection = configuredId || tokenId ? existingConn : undefined;
      const previous =
        knownConnection ??
        this.getState().connections.find(
          (conn): conn is DropboxConnectionConfig =>
            conn.providerType === 'dropbox' &&
            (conn.accountId ?? this.getOrCreateDropboxProvider(conn).getAccountLabel()) ===
              tokens.accountId
        );
      const sourceId = previous?.sourceId ?? `dropbox:${tokens.accountId}`;
      const tokenProvider = new DropboxProvider({
        sourceId,
        appKey: cfg.appKey,
        ...this.providerFactoryOptions,
      });
      tokenProvider.saveOAuthTokens(tokens);
      this.providerCache.delete(sourceId);
      this.upsertDropboxConnection({
        sourceId,
        displayName: cfg.displayName,
        appKey: cfg.appKey,
        booksSubfolder: cfg.booksSubfolder,
        syncFolder: previous?.syncFolder ?? cfg.syncFolder,
        enabled: true,
        metadataCatalogEnabled: previous?.metadataCatalogEnabled ?? cfg.metadataCatalogEnabled,
        accountId: tokens.accountId,
        lastConnectedAt: (this.providerFactoryOptions?.now ?? Date.now)(),
      });
      const latest = this.getState();
      // A sign-in for an unverified legacy slot can create a different account.
      // Keep the selected sync backend until the user explicitly changes it.
      const nextSyncId = latest.activeSyncSourceId ?? sourceId;
      if (latest.activeSyncSourceId !== nextSyncId) {
        this.saveState({ ...latest, activeSyncSourceId: nextSyncId });
      }

      let appliedCloudConfigSubfolder: string | undefined;
      const allowAutoSub =
        pending?.applyRemoteConfigIfEmpty ??
        !(existingConn?.providerType === 'dropbox' && existingConn.booksSubfolder.trim());
      const remoteApplied = await this.applyRemoteCloudConfig(sourceId, {
        allowAutoApplySubfolder: allowAutoSub,
      });
      if (remoteApplied.appliedSubfolder) {
        appliedCloudConfigSubfolder = remoteApplied.appliedSubfolder;
      } else if (!remoteApplied.found) {
        await this.persistCloudConfigForConnection(sourceId);
      }

      return {
        handled: true,
        sourceId,
        ...(appliedCloudConfigSubfolder ? { appliedCloudConfigSubfolder } : {}),
      };
    } catch (err) {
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
