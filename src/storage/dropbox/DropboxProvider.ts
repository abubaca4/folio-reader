import {
  type BookSourceProvider,
  type CatalogSourceIdentity,
  type CloudFileEntry,
  formatSourceUri,
  isBrowsableCloudBookFileName,
  joinRelativePosixPath,
  normalizeRelativePosixPath,
  type RangeDownloadOptions,
  type RangeDownloadResponse,
  type SyncFileMeta,
  type SyncProvider,
  validateCloudEntryName,
} from '@/storage/providers';

import { DropboxApi } from './api';
import { buildApiError, DropboxApiError, isNotFoundSummary, throwLoggedError } from './apiErrors';
import { DropboxAuth, type DropboxAuthTokens, type DropboxProviderOptions } from './auth';
import type { DropboxMetadataItem } from './metadata';
import { DropboxSyncFiles } from './syncFiles';
import { downloadFileRange } from './downloads';
import { DropboxUploads } from './uploads';

export { encodeDropboxApiArg } from './api';
export { DropboxApiError } from './apiErrors';
export {
  computeRuntimeRedirectUri,
  DEFAULT_DROPBOX_APP_KEY,
  generatePkceChallenge,
  type DropboxAuthTokens,
  type DropboxKeyValueStorage,
  type DropboxPkceTransaction,
  type DropboxProviderOptions,
} from './auth';

const DEFAULT_SYNC_DIR = '.cloudreader';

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

function parseDropboxTimestamp(item: DropboxMetadataItem): number {
  const raw = item.server_modified ?? item.client_modified;
  if (!raw) return 0;
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : 0;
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

  private booksSubfolder: string;
  private readonly auth: DropboxAuth;
  private readonly api: DropboxApi;
  private readonly syncFiles: DropboxSyncFiles;
  private readonly uploads: DropboxUploads;

  private readonly ensuredFolders = new Set<string>();

  constructor(options: DropboxProviderOptions = {}) {
    this.sourceId = options.sourceId?.trim() || 'dropbox:default';
    this.displayName = options.displayName?.trim() || 'Dropbox';
    this.booksSubfolder = normalizeRelativePosixPath(options.booksSubfolder ?? '');
    const syncFolder =
      normalizeRelativePosixPath(options.syncFolder ?? DEFAULT_SYNC_DIR) || DEFAULT_SYNC_DIR;
    const fetchFn = options.fetchFn ?? ((...args) => globalThis.fetch(...args));
    this.auth = new DropboxAuth(this.sourceId, fetchFn, options);
    this.api = new DropboxApi(fetchFn, (request) => this.auth.authorizedFetch(request));
    this.syncFiles = new DropboxSyncFiles(syncFolder, this.api, (path) =>
      this.collectListFolderEntries(path)
    );
    this.uploads = new DropboxUploads(this.api, options);
  }

  getAppKey(): string {
    return this.auth.getAppKey();
  }

  setAppKey(appKey: string): void {
    this.auth.setAppKey(appKey);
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
    return this.auth.getAccountLabel();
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

  isAuthenticated(): Promise<boolean> {
    return this.auth.isAuthenticated();
  }

  createAuthorizationRequest(redirectUri?: string) {
    return this.auth.createAuthorizationRequest(redirectUri);
  }

  authenticate(): Promise<void> {
    return this.auth.authenticate();
  }

  handleOAuthCallback(callbackUrl: string): Promise<DropboxAuthTokens> {
    return this.auth.handleOAuthCallback(callbackUrl);
  }

  exchangeOAuthCode(callbackUrl: string): Promise<DropboxAuthTokens & { accountId: string }> {
    return this.auth.exchangeOAuthCode(callbackUrl);
  }

  saveOAuthTokens(tokens: DropboxAuthTokens & { accountId: string }): void {
    this.auth.saveOAuthTokens(tokens);
  }

  refreshAccessToken(): Promise<DropboxAuthTokens> {
    return this.auth.refreshAccessToken();
  }

  logout(): Promise<void> {
    return this.auth.logout(() => {
      this.ensuredFolders.clear();
      this.syncFiles.clearCloudConfigCache();
    });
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

  private async collectListFolderEntries(
    apiPath: string
  ): Promise<{ ok: true; entries: DropboxMetadataItem[] } | { ok: false; err: DropboxApiError }> {
    const items: DropboxMetadataItem[] = [];
    const firstRes = await this.api.apiRpcNoThrow<DropboxListFolderResponse>('/files/list_folder', {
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
      page = await this.api.apiRpc<DropboxListFolderResponse>('/files/list_folder/continue', {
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

    const response = await this.api.postRpc('/files/create_folder_v2', {
      path: normalized,
      autorename: false,
    });

    if (response.ok) {
      this.ensuredFolders.add(normalized);
      return;
    }

    const err = await buildApiError(response, `Dropbox create_folder_v2 failed for ${normalized}`);
    if (response.status === 409 && err.code === 'CONFLICT') {
      this.ensuredFolders.add(normalized);
      return;
    }
    throwLoggedError(err, 'ensureFolderExists');
  }

  private shouldCreateBooksFolder(relativePath: string, error: DropboxApiError): boolean {
    return (
      !relativePath &&
      !!this.booksSubfolder &&
      !this.ensuredFolders.has(`/${this.booksSubfolder}`) &&
      error.status === 409 &&
      isNotFoundSummary(error.summary)
    );
  }

  async listDirectory(relativePath: string): Promise<CloudFileEntry[]> {
    const normRelative = normalizeRelativePosixPath(relativePath);
    const apiPath = this.toBooksApiPath(normRelative);
    let result = await this.collectListFolderEntries(apiPath);

    if (!result.ok && this.shouldCreateBooksFolder(normRelative, result.err)) {
      await this.ensureFolderExists(`/${this.booksSubfolder}`);
      result = await this.collectListFolderEntries(apiPath);
    }

    if (!result.ok) {
      throwLoggedError(result.err, '/files/list_folder');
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

    let firstRes = await this.api.apiRpcNoThrow<DropboxSearchV2Response>('/files/search_v2', {
      query: trimmed,
      options,
    });
    if (!firstRes.ok && this.shouldCreateBooksFolder(normBase, firstRes.err)) {
      await this.ensureFolderExists(`/${this.booksSubfolder}`);
      firstRes = await this.api.apiRpcNoThrow<DropboxSearchV2Response>('/files/search_v2', {
        query: trimmed,
        options,
      });
    }
    if (!firstRes.ok) {
      throwLoggedError(firstRes.err, '/files/search_v2');
    }
    if (this.booksSubfolder) {
      this.ensuredFolders.add(`/${this.booksSubfolder}`);
    }

    const matches = await this.collectSearchMatches(firstRes.data);
    const out: CloudFileEntry[] = [];
    for (const match of matches) {
      const item = match.metadata?.metadata;
      if (!item) continue;
      if (item['.tag'] === 'folder') {
        out.push(this.mapMetadataToCloudEntry(item));
      } else if (item['.tag'] === 'file' && isBrowsableCloudBookFileName(item.name)) {
        out.push(this.mapMetadataToCloudEntry(item));
      }
    }
    return out;
  }

  private async collectSearchMatches(firstPage: DropboxSearchV2Response) {
    const matches: DropboxSearchMatchV2[] = [];
    let page = firstPage;
    if (Array.isArray(page.matches)) {
      matches.push(...page.matches);
    }

    while (page.has_more && page.cursor && matches.length < 200) {
      page = await this.api.apiRpc<DropboxSearchV2Response>('/files/search/continue_v2', {
        cursor: page.cursor,
      });
      if (Array.isArray(page.matches)) {
        matches.push(...page.matches);
      }
    }
    return matches;
  }

  async getFileMeta(relativePath: string): Promise<CloudFileEntry | null> {
    const apiPath = this.toBooksApiPath(relativePath);
    if (!apiPath) return null;

    const response = await this.api.postRpc('/files/get_metadata', {
      path: apiPath,
      include_deleted: false,
    });

    if (!response.ok) {
      const err = await buildApiError(response, 'Dropbox get_metadata failed');
      if (response.status === 409 && isNotFoundSummary(err.summary)) {
        return null;
      }
      throwLoggedError(err, 'getFileMeta');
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

  downloadFileRange(
    relativePath: string,
    options?: RangeDownloadOptions
  ): Promise<RangeDownloadResponse> {
    return downloadFileRange(this.api, this.toBooksApiPath(relativePath), relativePath, options);
  }

  async createFolder(parentPath: string, folderName: string): Promise<void> {
    const validName = validateCloudEntryName(folderName);
    if (!validName) {
      throw new DropboxApiError('Invalid folder name', 400, 'malformed_path', 'INVALID_PATH');
    }
    const targetRel = joinRelativePosixPath(parentPath, validName);
    const apiPath = this.toBooksApiPath(targetRel);
    const response = await this.api.postRpc('/files/create_folder_v2', {
      path: apiPath,
      autorename: false,
    });
    if (!response.ok) {
      const err = await buildApiError(response, `Dropbox createFolder failed for ${apiPath}`);
      throwLoggedError(err, 'createFolder');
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
    const apiPath = this.toBooksApiPath(joinRelativePosixPath(parentPath, validName));
    return this.uploads.upload(apiPath, file, onProgress, signal);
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

    const response = await this.api.postRpc('/files/move_v2', {
      from_path: fromPath,
      to_path: toPath,
      autorename: false,
    });
    if (!response.ok) {
      const err = await buildApiError(response, `Dropbox renameEntry failed for ${fromPath}`);
      throwLoggedError(err, 'renameEntry');
    }
  }

  async deleteEntry(entryPath: string, _isFolder: boolean): Promise<void> {
    const normSrc = normalizeRelativePosixPath(entryPath);
    if (!normSrc) {
      throw new DropboxApiError('Delete path is required', 400, 'malformed_path', 'INVALID_PATH');
    }
    const apiPath = this.toBooksApiPath(normSrc);
    const response = await this.api.postRpc('/files/delete_v2', { path: apiPath });
    if (!response.ok) {
      const err = await buildApiError(response, `Dropbox deleteEntry failed for ${apiPath}`);
      throwLoggedError(err, 'deleteEntry');
    }
  }

  readCloudConfigFile(): Promise<Uint8Array | null> {
    return this.syncFiles.readCloudConfigFile();
  }

  writeCloudConfigFile(data: Uint8Array): Promise<void> {
    return this.syncFiles.writeCloudConfigFile(data);
  }

  readSyncFile(relativePath: string): Promise<Uint8Array | null> {
    return this.syncFiles.readSyncFile(relativePath);
  }

  readVersionedSyncFile(path: string) {
    return this.syncFiles.readVersionedSyncFile(path);
  }

  writeVersionedSyncFile(
    path: string,
    data: Uint8Array,
    expectedVersion: string | null,
    contentType?: string
  ): Promise<void> {
    return this.syncFiles.writeVersionedSyncFile(path, data, expectedVersion, contentType);
  }

  getSyncFileMeta(relativePath: string): Promise<SyncFileMeta | null> {
    return this.syncFiles.getSyncFileMeta(relativePath);
  }

  writeSyncFile(relativePath: string, data: Uint8Array, contentType?: string): Promise<void> {
    return this.syncFiles.writeSyncFile(relativePath, data, contentType);
  }

  deleteSyncFile(relativePath: string): Promise<void> {
    return this.syncFiles.deleteSyncFile(relativePath);
  }
}
