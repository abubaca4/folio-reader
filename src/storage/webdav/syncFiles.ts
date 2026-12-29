import {
  type CloudFileEntry,
  normalizeRelativePosixPath,
  type SyncFileMeta,
} from '@/storage/providers';
import { buildHttpError, WebDavApiError } from './apiErrors';
import type { WebDavClient } from './client';
import {
  decodePathname,
  encodeRelativeSegments,
  normalizeDecodedCollectionPath,
  normalizeEtag,
  parseSizeBytes,
  parseTimestampMs,
} from './metadata';

// RFC 9110 entity-tag grammar, excluding weak validators, lists and the wildcard.
const STRONG_ETAG = /^"[\x21\x23-\x7e\x80-\xff]*"$/;

export class WebDavSyncFiles {
  private readonly ensuredFolders = new Set<string>();

  constructor(
    private readonly normalizedBaseUrl: string,
    private readonly syncFolder: string,
    private readonly client: WebDavClient
  ) {}

  clearEnsuredFolders(): void {
    this.ensuredFolders.clear();
  }

  private buildSyncUrl(relativePath: string, asCollection = false): string {
    const normRel = normalizeRelativePosixPath(relativePath);
    if (!normRel && !asCollection) {
      throw new WebDavApiError('Sync relativePath must be non-empty', 400, 'INVALID_PATH');
    }
    const combined = normRel ? `${this.syncFolder}/${normRel}` : this.syncFolder;
    const encoded = encodeRelativeSegments(combined);
    const url = `${this.normalizedBaseUrl}/${encoded}`;
    return asCollection ? `${url}/` : url;
  }

  /** Marks every sync subfolder found in a parent listing as already ensured. */
  private cacheDiscoveredSyncFolders(entries: CloudFileEntry[]): void {
    const syncRoot = normalizeDecodedCollectionPath(
      decodePathname(new URL(this.buildSyncUrl('', true)).pathname)
    );
    for (const entry of entries) {
      if (!entry.isFolder) continue;
      const entryPath = normalizeDecodedCollectionPath(entry.id);
      if (entryPath === syncRoot) {
        this.ensuredFolders.add('');
      } else if (entryPath.startsWith(`${syncRoot}/`)) {
        this.ensuredFolders.add(entryPath.slice(syncRoot.length + 1));
      }
    }
  }

  private async ensureFolderCollection(syncSubfolderPath: string): Promise<void> {
    const normSub = normalizeRelativePosixPath(syncSubfolderPath);
    if (this.ensuredFolders.has(normSub)) return;

    const url = this.buildSyncUrl(normSub, true);
    // List the parent collection first: only MKCOL when this folder is absent
    // from the listing, so an existing sync tree produces no 405 responses.
    // Folders discovered in the listing are cached for sibling ensures.
    const entries = await this.client.listParentCollectionEntries(url);
    if (entries) {
      this.cacheDiscoveredSyncFolders(entries);
      if (this.ensuredFolders.has(normSub)) return;
    }

    const response = await this.client.performFetch(url, {
      method: 'MKCOL',
      headers: this.client.getAuthHeaders(),
    });

    // RFC 4918: 201 Created = created; 405 Method Not Allowed (or 301) = collection
    // already exists (kept as a race/indeterminate-listing fallback).
    if (response.ok || response.status === 405 || response.status === 301) {
      this.ensuredFolders.add(normSub);
      return;
    }

    throw await buildHttpError(response, `MKCOL ${normSub || this.syncFolder}`);
  }

  private async ensureSyncParentFolders(relativePath: string): Promise<void> {
    await this.ensureFolderCollection('');
    const norm = normalizeRelativePosixPath(relativePath);
    const parts = norm.split('/').filter(Boolean);
    for (let i = 0; i < parts.length - 1; i++) {
      const sub = parts.slice(0, i + 1).join('/');
      await this.ensureFolderCollection(sub);
    }
  }

  private buildBasePathUrl(relativePath: string, asCollection = false): string {
    const normRel = normalizeRelativePosixPath(relativePath);
    const encoded = encodeRelativeSegments(normRel);
    const url = encoded ? `${this.normalizedBaseUrl}/${encoded}` : this.normalizedBaseUrl;
    return asCollection ? `${url}/` : url;
  }

  private async readBaseRootLegacyFile(baseRelativePath: string): Promise<Uint8Array | null> {
    const url = this.buildBasePathUrl(baseRelativePath, false);
    const response = await this.client.performFetch(url, {
      method: 'GET',
      headers: this.client.getAuthHeaders(),
    });
    if (response.status === 404) {
      return null;
    }
    if (!response.ok) {
      throw await buildHttpError(response, `readLegacy(${baseRelativePath})`);
    }
    return new Uint8Array(await response.arrayBuffer());
  }

  async readLegacyFile(name: string): Promise<Uint8Array | null> {
    if (this.syncFolder === '.folio-reader') return null;
    try {
      return await this.readBaseRootLegacyFile(`.folio-reader/${name}`);
    } catch {
      return null;
    }
  }

  private getSyncResponse(path: string): Promise<Response> {
    return this.client.performFetch(this.buildSyncUrl(path, false), {
      method: 'GET',
      headers: this.client.getAuthHeaders(),
    });
  }

  async readFile(relativePath: string): Promise<Uint8Array | null> {
    const response = await this.getSyncResponse(relativePath);
    if (response.status === 404) {
      if (normalizeRelativePosixPath(relativePath) === 'metadata-catalog.json.gz') {
        return this.readLegacyFile('metadata-catalog.json.gz');
      }
      return null;
    }
    if (!response.ok) {
      throw await buildHttpError(response, 'readSyncFile');
    }
    return new Uint8Array(await response.arrayBuffer());
  }

  async readVersionedFile(path: string) {
    const response = await this.getSyncResponse(path);
    if (response.status === 404) return { data: null, version: null };
    if (!response.ok) throw await buildHttpError(response, 'readVersionedSyncFile');
    const version = response.headers.get('ETag');
    if (!version || !STRONG_ETAG.test(version)) {
      throw new WebDavApiError(
        'Safe sync requires a strong ETag on GET; expose ETag in the WebDAV CORS configuration.',
        response.status
      );
    }
    return { data: new Uint8Array(await response.arrayBuffer()), version };
  }

  async getFileMeta(relativePath: string): Promise<SyncFileMeta | null> {
    const url = this.buildSyncUrl(relativePath, false);
    const response = await this.client.performFetch(url, {
      method: 'HEAD',
      headers: this.client.getAuthHeaders(),
    });
    if (response.status === 404 || response.status === 405 || response.status === 501) {
      return null;
    }
    if (!response.ok) {
      return null;
    }
    const len = parseSizeBytes(response.headers.get('Content-Length'));
    const mtime = parseTimestampMs(response.headers.get('Last-Modified'));
    const eTag = normalizeEtag(response.headers.get('ETag'));
    return {
      ...(eTag ? { eTag } : {}),
      ...(mtime > 0 ? { mtime } : {}),
      ...(len > 0 ? { size: len } : {}),
    };
  }

  async putVersionedFile(
    path: string,
    data: Uint8Array,
    expectedVersion: string | null,
    contentType: string
  ): Promise<void> {
    if (expectedVersion !== null && !STRONG_ETAG.test(expectedVersion)) {
      throw new WebDavApiError('If-Match requires a single strong ETag', 0);
    }
    await this.putFile(path, data, contentType, expectedVersion);
  }

  async putFile(
    relativePath: string,
    data: Uint8Array,
    contentType: string,
    expectedVersion?: string | null
  ): Promise<void> {
    await this.ensureSyncParentFolders(relativePath);
    const url = this.buildSyncUrl(relativePath, false);
    const headers = new Headers(this.client.getAuthHeaders());
    headers.set('Content-Type', contentType);
    if (expectedVersion === null) headers.set('If-None-Match', '*');
    else if (expectedVersion !== undefined) headers.set('If-Match', expectedVersion);
    const sendPut = () => {
      const bodyCopy = new Uint8Array(data.byteLength);
      bodyCopy.set(data);
      return this.client.performFetch(url, {
        method: 'PUT',
        headers,
        body: bodyCopy,
      });
    };

    let response = await sendPut();
    if (response.status === 409) {
      this.ensuredFolders.clear();
      if (expectedVersion === undefined) {
        await this.ensureSyncParentFolders(relativePath);
        response = await sendPut();
      }
    }
    if (
      expectedVersion !== undefined &&
      (response.status === 409 ||
        response.status === 412 ||
        (expectedVersion !== null && response.status === 404))
    ) {
      throw new WebDavApiError(
        'Conditional PUT failed: re-read the sync file before retrying',
        response.status,
        'CONFLICT'
      );
    }
    if (!response.ok) {
      throw await buildHttpError(response, 'writeSyncFile');
    }
  }

  async deleteFile(relativePath: string): Promise<void> {
    const url = this.buildSyncUrl(relativePath, false);
    const response = await this.client.performFetch(url, {
      method: 'DELETE',
      headers: this.client.getAuthHeaders(),
    });
    if (response.status === 404) {
      return;
    }
    if (!response.ok) {
      throw await buildHttpError(response, 'deleteSyncFile');
    }
  }
}
