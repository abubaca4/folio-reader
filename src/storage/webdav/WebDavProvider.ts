import {
  type BookSourceProvider,
  type CatalogSourceIdentity,
  type CloudFileEntry,
  formatHttpRangeHeader,
  formatSourceUri,
  joinRelativePosixPath,
  normalizeRelativePosixPath,
  type RangeDownloadOptions,
  type RangeDownloadResponse,
  type SyncFileMeta,
  type SyncProvider,
  validateCloudEntryName,
  webDavAccountLabel,
} from '@/storage/providers';
import { buildHttpError, WebDavApiError } from './apiErrors';
import { WebDavClient } from './client';
import { downloadRangeResponse } from './downloadRange';
import {
  decodePathname,
  encodeRelativeSegments,
  normalizeEtag,
  parseSizeBytes,
  parseTimestampMs,
} from './metadata';
import { parsePropfindXmlResponses } from './propfind';
import { WebDavSyncFiles } from './syncFiles';
import type { WebDavAuthConfig, WebDavProviderOptions } from './types';

export { WebDavApiError } from './apiErrors';
export type { WebDavAuthConfig, WebDavProviderOptions } from './types';

const DEFAULT_SYNC_DIR = '.cloudreader';

export class WebDavProvider implements BookSourceProvider, SyncProvider {
  readonly sourceId: string;
  readonly providerType = 'webdav' as const;
  readonly displayName: string;
  readonly canWrite: boolean;

  private readonly normalizedBaseUrl: string;
  private readonly basePathnameDecoded: string;
  private readonly booksRootPath: string;
  private readonly auth: WebDavAuthConfig;
  private readonly client: WebDavClient;
  private readonly syncFiles: WebDavSyncFiles;

  constructor(options: WebDavProviderOptions) {
    const cleanedBase = options.baseUrl.trim().replace(/\/+$/, '');
    const parsed = new URL(cleanedBase);
    this.normalizedBaseUrl = cleanedBase;
    this.basePathnameDecoded = decodePathname(parsed.pathname);
    this.sourceId = options.sourceId?.trim() || 'webdav:default';
    this.displayName = options.displayName?.trim() || parsed.host || 'WebDAV';
    this.booksRootPath = normalizeRelativePosixPath(options.booksRootPath ?? '');
    const syncFolder =
      normalizeRelativePosixPath(options.syncFolder ?? DEFAULT_SYNC_DIR) || DEFAULT_SYNC_DIR;
    this.auth = options.auth ?? { type: 'none' };
    this.canWrite = !options.readOnly;
    const fetchFn = options.fetchFn ?? ((...args) => globalThis.fetch(...args));
    this.client = new WebDavClient(cleanedBase, this.auth, fetchFn);
    this.syncFiles = new WebDavSyncFiles(cleanedBase, syncFolder, this.client);
  }

  getAccountLabel(): string | undefined {
    return webDavAccountLabel(
      this.normalizedBaseUrl,
      this.auth.type === 'basic' ? this.auth.username : ''
    );
  }

  getCatalogSourceIdentity(): CatalogSourceIdentity {
    return {
      providerType: this.providerType,
      accountIdOrUrl: this.normalizedBaseUrl,
      booksSubfolder: this.booksRootPath,
    };
  }

  formatSourceUri(relativePath: string): string {
    return formatSourceUri({
      accountLabel: this.getAccountLabel(),
      providerType: 'webdav',
      relativePath,
    });
  }

  private buildBooksUrl(relativePath: string, asCollection = false): string {
    const combined = [this.booksRootPath, normalizeRelativePosixPath(relativePath)]
      .filter(Boolean)
      .join('/');
    const encoded = encodeRelativeSegments(combined);
    const url = encoded ? `${this.normalizedBaseUrl}/${encoded}` : this.normalizedBaseUrl;
    return asCollection ? `${url}/` : url;
  }

  private getBooksRootDecodedPath(): string {
    if (!this.booksRootPath) return this.basePathnameDecoded;
    return `${this.basePathnameDecoded}/${this.booksRootPath}`;
  }

  private buildBaseRootCollectionUrl(): string {
    return `${this.normalizedBaseUrl}/`;
  }

  private buildSubpathCollectionUrl(subPath: string): string {
    const encoded = encodeRelativeSegments(subPath);
    return encoded ? `${this.normalizedBaseUrl}/${encoded}/` : `${this.normalizedBaseUrl}/`;
  }

  async isAuthenticated(): Promise<boolean> {
    return Boolean(this.normalizedBaseUrl);
  }

  async authenticate(): Promise<void> {
    await this.testConnection();
  }

  async logout(): Promise<void> {
    this.syncFiles.clearEnsuredFolders();
  }

  /**
   * Two-step connection verification:
   * 1. Probes base WebDAV URL (`PROPFIND Depth: 0` with trailing `/`).
   * 2. If `booksRootPath` is set, checks the parent listing first and only
   *    `MKCOL`s the segments that are actually missing (reporting a clear
   *    `SUBFOLDER_CREATE_FAILED` error on read-only `403` failures).
   */
  async testConnection(): Promise<void> {
    await this.client.probeCollection(this.buildBaseRootCollectionUrl(), 'base');

    if (!this.booksRootPath) {
      return;
    }

    const subfolderUrl = this.buildSubpathCollectionUrl(this.booksRootPath);
    if (await this.client.booksCollectionExists(subfolderUrl)) return;

    const segments = this.booksRootPath.split('/').filter(Boolean);
    for (let i = 0; i < segments.length; i++) {
      const prefix = segments.slice(0, i + 1).join('/');
      const mkUrl = this.buildSubpathCollectionUrl(prefix);
      if (mkUrl !== subfolderUrl && (await this.client.booksCollectionExists(mkUrl))) continue;
      const mkResp = await this.client.performFetch(mkUrl, {
        method: 'MKCOL',
        headers: this.client.getAuthHeaders(),
      });
      if (mkResp.ok) continue;
      if (mkResp.status === 405 && (await this.client.probeCollection(mkUrl))) continue;
      if (mkResp.status === 403 || mkResp.status === 405 || mkResp.status === 409) {
        throw new WebDavApiError(
          `Unable to create WebDAV subfolder "${this.booksRootPath}" (${mkResp.status})`,
          mkResp.status,
          'SUBFOLDER_CREATE_FAILED',
          `MKCOL ${mkResp.status}`
        );
      }
      throw await buildHttpError(mkResp, `testConnection(MKCOL ${prefix})`);
    }
  }

  // -------------------- BookSourceProvider --------------------

  async listDirectory(relativePath: string): Promise<CloudFileEntry[]> {
    const url = this.buildBooksUrl(relativePath, true);
    const response = await this.client.performFetch(url, this.client.collectionPropfindInit('1'));

    if (!response.ok && response.status !== 207) {
      throw await buildHttpError(response, 'listDirectory');
    }

    const xmlText = await response.text();
    const queriedDecoded = decodePathname(new URL(url).pathname);
    return parsePropfindXmlResponses({
      xmlText,
      requestUrl: url,
      booksRootDecodedPath: this.getBooksRootDecodedPath(),
      queriedDecodedPath: queriedDecoded,
      skipQueriedSelf: true,
    });
  }

  async getFileMeta(relativePath: string): Promise<CloudFileEntry | null> {
    const cleanRel = normalizeRelativePosixPath(relativePath);
    if (!cleanRel) return null;
    const url = this.buildBooksUrl(cleanRel, false);

    const response = await this.client.performFetch(url, this.client.collectionPropfindInit('0'));

    if (response.status === 404) {
      return null;
    }

    if (response.status === 405 || response.status === 501) {
      const headResp = await this.client.performFetch(url, {
        method: 'HEAD',
        headers: this.client.getAuthHeaders(),
      });
      if (headResp.status === 404) return null;
      if (!headResp.ok) {
        throw await buildHttpError(headResp, 'getFileMeta(HEAD)');
      }
      const len = parseSizeBytes(headResp.headers.get('Content-Length'));
      const mtime = parseTimestampMs(headResp.headers.get('Last-Modified'));
      const eTag = normalizeEtag(headResp.headers.get('ETag'));
      return {
        id: decodePathname(new URL(url).pathname) || cleanRel,
        name: cleanRel.split('/').pop() || cleanRel,
        relativePath: cleanRel,
        isFolder: false,
        size: len,
        mtime,
        eTag,
      };
    }

    if (!response.ok && response.status !== 207) {
      throw await buildHttpError(response, 'getFileMeta');
    }

    const xmlText = await response.text();
    const parsed = parsePropfindXmlResponses({
      xmlText,
      requestUrl: url,
      booksRootDecodedPath: this.getBooksRootDecodedPath(),
      queriedDecodedPath: decodePathname(new URL(url).pathname),
      skipQueriedSelf: false,
    });
    return parsed[0] ?? null;
  }

  async downloadFileStream(
    relativePath: string,
    signal?: AbortSignal
  ): Promise<ReadableStream<Uint8Array>> {
    const res = await this.downloadFileRange(relativePath, { signal });
    return res.stream;
  }

  /**
   * Downloads a file or HTTP byte range (`206 Partial Content`, falling back gracefully to `200 OK`
   * when servers ignore `Range` and throwing `RANGE_NOT_SATISFIABLE` on HTTP `416`).
   * Ensure WebDAV nginx CORS includes `MOVE` in `Access-Control-Allow-Methods`,
   * exposes `Accept-Ranges, ETag, Content-Length, Content-Range, Last-Modified`,
   * and allows `Authorization, Content-Type, Depth, If-Modified-Since, Range, Destination, Overwrite`.
   */
  async downloadFileRange(
    relativePath: string,
    options?: RangeDownloadOptions
  ): Promise<RangeDownloadResponse> {
    const url = this.buildBooksUrl(relativePath, false);
    const rangeHeader = formatHttpRangeHeader(options);
    const headers: Record<string, string> = {
      ...this.client.getAuthHeaders(),
      ...(rangeHeader ? { Range: rangeHeader } : {}),
    };
    const response = await this.client.performFetch(url, {
      method: 'GET',
      headers,
      signal: options?.signal,
    });
    if (response.status === 416) {
      throw new WebDavApiError('Range not satisfiable', 416, 'RANGE_NOT_SATISFIABLE');
    }
    if (!response.ok && response.status !== 206) {
      throw await buildHttpError(response, 'downloadFileRange');
    }
    return downloadRangeResponse(response);
  }

  private assertWritable(): void {
    if (!this.canWrite) {
      throw new WebDavApiError(
        'WebDAV connection is configured as read-only',
        403,
        'MISSING_PERMISSIONS'
      );
    }
  }

  async createFolder(parentPath: string, folderName: string): Promise<void> {
    this.assertWritable();
    const validName = validateCloudEntryName(folderName);
    if (!validName) {
      throw new WebDavApiError('Invalid folder name', 400, 'INVALID_PATH');
    }
    const targetRel = joinRelativePosixPath(parentPath, validName);
    const url = this.buildBooksUrl(targetRel, true);
    const existing = await this.client.collectionExistsInParentListing(url);
    if (existing === true || existing === 'file') {
      throw new WebDavApiError(`Folder already exists: ${targetRel}`, 405, 'CONFLICT');
    }
    const response = await this.client.performFetch(url, {
      method: 'MKCOL',
      headers: this.client.getAuthHeaders(),
    });
    if (response.status === 405) {
      throw new WebDavApiError(`Folder already exists: ${targetRel}`, 405, 'CONFLICT');
    }
    if (!response.ok) {
      throw await buildHttpError(response, 'createFolder');
    }
  }

  async uploadFile(
    parentPath: string,
    file: File,
    onProgress?: (loaded: number, total: number) => void,
    signal?: AbortSignal
  ): Promise<void> {
    this.assertWritable();
    if (signal?.aborted) {
      throw new DOMException('Aborted', 'AbortError');
    }
    const validName = validateCloudEntryName(file.name);
    if (!validName) {
      throw new WebDavApiError('Invalid file name', 400, 'INVALID_PATH');
    }
    const targetRel = joinRelativePosixPath(parentPath, validName);
    const url = this.buildBooksUrl(targetRel, false);
    const total = file.size;
    onProgress?.(0, total);

    const body: BodyInit =
      total > 32 * 1024 * 1024 ? file : new Uint8Array(await file.arrayBuffer());
    if (signal?.aborted) {
      throw new DOMException('Aborted', 'AbortError');
    }
    const response = await this.client.performFetch(url, {
      method: 'PUT',
      headers: {
        ...this.client.getAuthHeaders(),
        'Content-Type': file.type || 'application/octet-stream',
      },
      body,
      signal,
    });
    if (!response.ok) {
      throw await buildHttpError(response, 'uploadFile');
    }
    onProgress?.(total, total);
  }

  async renameEntry(entryPath: string, newName: string, isFolder: boolean): Promise<void> {
    this.assertWritable();
    const validName = validateCloudEntryName(newName);
    if (!validName) {
      throw new WebDavApiError('Invalid entry name', 400, 'INVALID_PATH');
    }
    const normSrc = normalizeRelativePosixPath(entryPath);
    if (!normSrc) {
      throw new WebDavApiError('Source path is required', 400, 'INVALID_PATH');
    }
    const lastSlash = normSrc.lastIndexOf('/');
    const parent = lastSlash > 0 ? normSrc.slice(0, lastSlash) : '';
    const destRel = joinRelativePosixPath(parent, validName);
    const srcUrl = this.buildBooksUrl(normSrc, isFolder);
    const destUrl = this.buildBooksUrl(destRel, isFolder);
    if (srcUrl === destUrl) return;

    const response = await this.client.performFetch(srcUrl, {
      method: 'MOVE',
      headers: {
        ...this.client.getAuthHeaders(),
        Destination: destUrl,
        Overwrite: 'F',
      },
    });
    if (!response.ok) {
      throw await buildHttpError(response, 'renameEntry');
    }
  }

  async deleteEntry(entryPath: string, isFolder: boolean): Promise<void> {
    this.assertWritable();
    const normSrc = normalizeRelativePosixPath(entryPath);
    if (!normSrc) {
      throw new WebDavApiError('Delete path is required', 400, 'INVALID_PATH');
    }
    const url = this.buildBooksUrl(normSrc, isFolder);
    const response = await this.client.performFetch(url, {
      method: 'DELETE',
      headers: this.client.getAuthHeaders(),
    });
    if (!response.ok) {
      throw await buildHttpError(response, 'deleteEntry');
    }
  }

  async readCloudConfigFile(): Promise<Uint8Array | null> {
    const config = await this.readSyncFile('cloud-config.json');
    return config ?? this.syncFiles.readLegacyFile('cloud-config.json');
  }

  async writeCloudConfigFile(data: Uint8Array): Promise<void> {
    await this.writeSyncFile('cloud-config.json', data, 'application/json');
  }

  readSyncFile(relativePath: string): Promise<Uint8Array | null> {
    return this.syncFiles.readFile(relativePath);
  }

  readVersionedSyncFile(path: string) {
    return this.syncFiles.readVersionedFile(path);
  }

  getSyncFileMeta(relativePath: string): Promise<SyncFileMeta | null> {
    return this.syncFiles.getFileMeta(relativePath);
  }

  writeSyncFile(
    relativePath: string,
    data: Uint8Array,
    contentType = 'application/octet-stream'
  ): Promise<void> {
    return this.syncFiles.putFile(relativePath, data, contentType);
  }

  writeVersionedSyncFile(
    path: string,
    data: Uint8Array,
    expectedVersion: string | null,
    contentType = 'application/octet-stream'
  ): Promise<void> {
    return this.syncFiles.putVersionedFile(path, data, expectedVersion, contentType);
  }

  deleteSyncFile(relativePath: string): Promise<void> {
    return this.syncFiles.deleteFile(relativePath);
  }
}
