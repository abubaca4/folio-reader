import { computeRuntimeRedirectUri } from '../dropbox/DropboxProvider';
import type { OneDriveConnectionConfig } from '../onedrive/config';
import type { OneDriveProvider } from '../onedrive/OneDriveProvider';
import { webDavAccountLabel } from '../providers';
import type {
  BookSourceProvider,
  CatalogSourceIdentity,
  CloudFileEntry,
  RangeDownloadOptions,
  RangeDownloadResponse,
  SyncFileMeta,
  SyncProvider,
} from '../providers';
import type { WebDavProvider } from '../webdav/WebDavProvider';
import type { WebDavConnectionConfig } from '../webdav/types';

export function webDavLabel({ baseUrl, auth }: WebDavConnectionConfig) {
  return webDavAccountLabel(baseUrl, auth.type === 'basic' ? auth.username : '');
}

export class LazyWebDavProvider implements BookSourceProvider, SyncProvider {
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
      this.implPromise = import('../webdav/WebDavProvider').then(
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

export class LazyOneDriveProvider implements BookSourceProvider, SyncProvider {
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
    return (this.impl ??= import('../onedrive/OneDriveProvider').then(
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
    const { getOneDriveToken } = await import('../onedrive/oneDriveAuth');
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
    const { clearOneDriveAccount } = await import('../onedrive/oneDriveAuth');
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
