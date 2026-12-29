import { normalizeRelativePosixPath, type SyncFileMeta } from '../providers';
import type { DropboxApi } from './api';
import { buildApiError, DropboxApiError, isNotFoundSummary, throwLoggedError } from './apiErrors';
import type { DropboxMetadataItem } from './metadata';

export class DropboxSyncFiles {
  private cloudConfigChecked = false;
  private cachedCloudConfigBytes: Uint8Array | null = null;

  constructor(
    private readonly syncFolder: string,
    private readonly api: DropboxApi,
    private readonly collectListFolderEntries: (
      path: string
    ) => Promise<{ ok: true; entries: DropboxMetadataItem[] } | { ok: false; err: DropboxApiError }>
  ) {}

  clearCloudConfigCache(): void {
    this.cloudConfigChecked = false;
    this.cachedCloudConfigBytes = null;
  }

  private toSyncApiPath(relativePath: string): string {
    const norm = normalizeRelativePosixPath(relativePath);
    if (!norm) {
      throw new Error('Sync relativePath must be non-empty');
    }
    return `/${this.syncFolder}/${norm}`.replace(/\/+/g, '/');
  }

  private async downloadRawApiPath(apiPath: string, operation: string): Promise<Response | null> {
    const response = await this.api.postContent('/files/download', { path: apiPath });

    if (!response.ok) {
      const err = await buildApiError(response, `Dropbox ${operation} failed for ${apiPath}`);
      if (response.status === 409 && err.code === 'NOT_FOUND') {
        return null;
      }
      throwLoggedError(err, operation);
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

    const response = await this.api.postContent(
      '/files/upload',
      {
        path: apiPath,
        mode,
        // Without strict_conflict, Dropbox can recreate a deleted update target.
        ...(mode !== 'overwrite' && { strict_conflict: true }),
        autorename: false,
        mute: true,
      },
      { body: bodyCopy }
    );

    if (!response.ok) {
      const err = await buildApiError(response, `Dropbox ${operation} failed for ${apiPath}`);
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
      throwLoggedError(err, operation);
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
    const response = await this.api.postRpc('/files/get_metadata', { path: apiPath });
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
    const response = await this.api.postRpc('/files/delete_v2', { path: apiPath });

    if (!response.ok) {
      const err = await buildApiError(
        response,
        `Dropbox deleteSyncFile failed for ${relativePath}`
      );
      if (response.status === 409 && isNotFoundSummary(err.summary)) {
        return;
      }
      throwLoggedError(err, 'deleteSyncFile');
    }
  }
}
