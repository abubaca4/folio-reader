import { CloudStorageError, type CloudErrorCode } from '@/storage/errors';
import {
  type BookSourceProvider,
  type CatalogSourceIdentity,
  type CloudFileEntry,
  type RangeDownloadOptions,
  type RangeDownloadResponse,
  type SyncProvider,
  formatHttpRangeHeader,
  normalizeRelativePosixPath,
  parseContentRangeHeader,
} from '@/storage/providers';

const GRAPH_ORIGIN = 'https://graph.microsoft.com';
const DRIVE = `${GRAPH_ORIGIN}/v1.0/me/drive`;
const ROOT = `${DRIVE}/root`;
const ITEM_FIELDS = 'id,name,size,lastModifiedDateTime,eTag,file,folder,remoteItem';
const DOWNLOAD_URL = '@microsoft.graph.downloadUrl';

export interface OneDriveProviderOptions {
  sourceId: string;
  displayName: string;
  booksSubfolder: string;
  accountId: string;
  getAccessToken: () => Promise<string>;
  isAuthenticated: () => Promise<boolean>;
  authenticate: () => Promise<void>;
  logout: () => Promise<void>;
  fetchFn?: typeof fetch;
}

interface DriveItem {
  id: string;
  name: string;
  size?: number;
  lastModifiedDateTime?: string;
  eTag?: string;
  file?: object;
  folder?: object;
  remoteItem?: object;
  [DOWNLOAD_URL]?: string;
}

function error(code: CloudErrorCode, status?: number, message?: string): CloudStorageError {
  return new CloudStorageError({ code, status, message, providerType: 'onedrive' });
}

const STATUS_CODES: Partial<Record<number, CloudErrorCode>> = {
  400: 'INVALID_PATH',
  401: 'AUTH_EXPIRED',
  403: 'MISSING_PERMISSIONS',
  404: 'NOT_FOUND',
  409: 'CONFLICT',
  412: 'CONFLICT',
  413: 'PAYLOAD_TOO_LARGE',
  416: 'RANGE_NOT_SATISFIABLE',
  429: 'RATE_LIMITED',
  507: 'INSUFFICIENT_SPACE',
};

function parseAbsoluteUrl(raw?: string): URL | undefined {
  if (!raw) return undefined;
  try {
    return new URL(raw);
  } catch {
    return undefined;
  }
}

function checkResponse(response: Response): void {
  if (!response.ok) {
    void response.body?.cancel().catch(() => {});
    throw error(STATUS_CODES[response.status] ?? (response.status >= 500 ? 'SERVER_ERROR' : 'UNKNOWN'), response.status);
  }
}

function encodeSegment(segment: string): string {
  // Colons delimit Graph path expressions and are not valid OneDrive file names.
  if (!segment || segment === '.' || segment === '..' || /[:/\\]/.test(segment)) {
    throw error('INVALID_PATH');
  }
  return encodeURIComponent(segment);
}

function itemPath(base: string, path: string): string {
  return path ? `${base}:/${path.split('/').map(encodeSegment).join('/')}` : base;
}

function itemUrl(id: string): string {
  return `${DRIVE}/items/${encodeSegment(id)}`;
}

function modifiedTime(item: DriveItem): number | undefined {
  const time = Date.parse(item.lastModifiedDateTime ?? '');
  return Number.isFinite(time) ? time : undefined;
}

function fileSize(item: DriveItem): number | undefined {
  return typeof item.size === 'number' && Number.isSafeInteger(item.size) && item.size >= 0 ? item.size : undefined;
}

function toEntry(item: DriveItem, parent: string): CloudFileEntry {
  return {
    id: item.id,
    name: item.name,
    relativePath: parent ? `${parent}/${item.name}` : item.name,
    isFolder: Boolean(item.folder),
    size: fileSize(item) ?? 0,
    mtime: modifiedTime(item) ?? 0,
    eTag: item.eTag,
  };
}

export class OneDriveProvider implements BookSourceProvider, SyncProvider {
  readonly providerType = 'onedrive';
  readonly canWrite = false;
  readonly sourceId: string;
  readonly displayName: string;
  private readonly booksSubfolder: string;
  private readonly fetchFn: typeof fetch;

  constructor(private readonly options: OneDriveProviderOptions) {
    this.sourceId = options.sourceId;
    this.displayName = options.displayName;
    this.booksSubfolder = normalizeRelativePosixPath(options.booksSubfolder);
    this.fetchFn = options.fetchFn ?? globalThis.fetch.bind(globalThis);
  }

  getAccountLabel(): string {
    return this.options.accountId;
  }

  getCatalogSourceIdentity(): CatalogSourceIdentity {
    return { providerType: this.providerType, accountIdOrUrl: this.options.accountId, booksSubfolder: this.booksSubfolder };
  }

  isAuthenticated(): Promise<boolean> {
    return this.options.isAuthenticated();
  }

  authenticate(): Promise<void> {
    return this.options.authenticate();
  }

  logout(): Promise<void> {
    return this.options.logout();
  }

  private async request(url: string, init: RequestInit): Promise<Response> {
    try {
      return await this.fetchFn(url, { cache: 'no-store', credentials: 'omit', ...init });
    } catch (err) {
      if (init.signal?.aborted || (err instanceof Error && err.name === 'AbortError')) throw err;
      // In particular, don't expose signed download URLs in error details.
      throw error('NETWORK_ERROR');
    }
  }

  private async graph(url: string, init: RequestInit = {}): Promise<Response> {
    const parsed = parseAbsoluteUrl(url);
    if (parsed?.origin !== GRAPH_ORIGIN || parsed.username || parsed.password) {
      throw error('UNKNOWN', undefined, 'Unexpected OneDrive Graph URL');
    }
    init.signal?.throwIfAborted();
    const headers = new Headers(init.headers);
    headers.set('Authorization', `Bearer ${await this.options.getAccessToken()}`);
    return this.request(url, { ...init, headers, redirect: 'error' });
  }

  private bookPath(relativePath: string): string {
    return [this.booksSubfolder, relativePath].filter(Boolean).join('/');
  }

  private async getItem(url: string, select: string, signal?: AbortSignal): Promise<DriveItem | null> {
    const response = await this.graph(`${url}?$select=${select}`, { signal });
    if (response.status === 404) {
      void response.body?.cancel().catch(() => {});
      return null;
    }
    checkResponse(response);
    return response.json() as Promise<DriveItem>;
  }

  async listDirectory(relativePath: string): Promise<CloudFileEntry[]> {
    const path = normalizeRelativePosixPath(relativePath);
    const bookPath = this.bookPath(path);
    let next = `${itemPath(ROOT, bookPath)}${bookPath ? ':' : ''}/children?$select=${ITEM_FIELDS}`;
    const visited = new Set<string>();
    const entries: CloudFileEntry[] = [];
    while (next) {
      if (visited.has(next)) throw error('UNKNOWN', undefined, 'OneDrive returned a repeated page URL');
      visited.add(next);
      const response = await this.graph(next);
      checkResponse(response);
      const page = await response.json() as { value: DriveItem[]; '@odata.nextLink'?: string };
      for (const item of page.value) {
        if (!item.remoteItem && (item.file || item.folder)) entries.push(toEntry(item, path));
      }
      next = page['@odata.nextLink'] ?? '';
    }
    return entries;
  }

  async getFileMeta(relativePath: string): Promise<CloudFileEntry | null> {
    const path = normalizeRelativePosixPath(relativePath);
    const item = await this.getItem(itemPath(ROOT, this.bookPath(path)), ITEM_FIELDS);
    if (!item || item.remoteItem) return null;
    const entry = toEntry(item, '');
    return { ...entry, relativePath: path };
  }

  private async download(item: DriveItem, options?: RangeDownloadOptions): Promise<RangeDownloadResponse> {
    if (!item.file || item.remoteItem) throw error('NOT_FILE');
    const url = parseAbsoluteUrl(item[DOWNLOAD_URL]);
    if (url?.protocol !== 'https:' || url.username || url.password) {
      throw error('UNKNOWN', undefined, 'Invalid OneDrive download URL');
    }
    const range = formatHttpRangeHeader(options);
    const response = await this.request(url.href, {
      headers: range ? { Range: range } : undefined,
      signal: options?.signal,
      referrerPolicy: 'no-referrer',
    });
    checkResponse(response);
    if (!response.body) throw error('NETWORK_ERROR', response.status, 'Missing OneDrive download body');
    const { start, end, totalSize } = parseContentRangeHeader(response.headers.get('Content-Range'));
    return {
      stream: response.body,
      status: response.status,
      contentRangeStart: start,
      contentRangeEnd: end,
      // Content-Range may not be CORS-exposed; don't mistake a partial Content-Length for the file size.
      totalSize: totalSize ?? fileSize(item),
      eTag: item.eTag,
      lastModified: modifiedTime(item),
    };
  }

  async downloadFileRange(relativePath: string, options?: RangeDownloadOptions): Promise<RangeDownloadResponse> {
    const path = this.bookPath(normalizeRelativePosixPath(relativePath));
    const item = await this.getItem(itemPath(ROOT, path), `${ITEM_FIELDS},${DOWNLOAD_URL}`, options?.signal);
    if (!item) throw error('NOT_FOUND', 404);
    return this.download(item, options);
  }

  async downloadFileStream(relativePath: string, signal?: AbortSignal): Promise<ReadableStream<Uint8Array>> {
    return (await this.downloadFileRange(relativePath, { signal })).stream;
  }

  private syncPath(relativePath: string): string[] {
    const parts = normalizeRelativePosixPath(relativePath).split('/');
    // Validate before looking up (which can provision) the app folder.
    parts.forEach(encodeSegment);
    return parts;
  }

  private async appRoot(): Promise<string> {
    const response = await this.graph(`${DRIVE}/special/approot`);
    checkResponse(response);
    const root = await response.json() as DriveItem;
    if (!root.folder || root.remoteItem) throw error('NOT_FOLDER');
    return itemUrl(root.id);
  }

  async readSyncFile(relativePath: string): Promise<Uint8Array | null> {
    const path = this.syncPath(relativePath).join('/');
    const item = await this.getItem(itemPath(await this.appRoot(), path), `${ITEM_FIELDS},${DOWNLOAD_URL}`);
    if (!item) return null;
    const { stream } = await this.download(item);
    return new Uint8Array(await new Response(stream).arrayBuffer());
  }

  private async ensureChildFolder(parent: string, name: string): Promise<string> {
    const path = itemPath(parent, name);
    let folder = await this.getItem(path, ITEM_FIELDS);
    if (!folder) {
      const response = await this.graph(`${parent}/children`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, folder: {}, '@microsoft.graph.conflictBehavior': 'fail' }),
      });
      if (response.status === 409) {
        // Another device may have created the same path after our lookup.
        void response.body?.cancel().catch(() => {});
        folder = await this.getItem(path, ITEM_FIELDS);
        if (!folder) throw error('CONFLICT', 409);
      } else {
        checkResponse(response);
        folder = await response.json() as DriveItem;
      }
    }
    if (!folder.folder || folder.remoteItem) throw error('NOT_FOLDER');
    return itemUrl(folder.id);
  }

  async writeSyncFile(relativePath: string, data: Uint8Array, contentType = 'application/octet-stream'): Promise<void> {
    const parts = this.syncPath(relativePath);
    const name = parts.pop()!;
    let parent = await this.appRoot();
    for (const folder of parts) parent = await this.ensureChildFolder(parent, folder);
    const response = await this.graph(`${itemPath(parent, name)}:/content`, {
      method: 'PUT',
      headers: { 'Content-Type': contentType },
      body: new Uint8Array(data),
    });
    checkResponse(response);
    void response.body?.cancel().catch(() => {});
  }

  async deleteSyncFile(relativePath: string): Promise<void> {
    const path = this.syncPath(relativePath).join('/');
    const item = await this.getItem(itemPath(await this.appRoot(), path), ITEM_FIELDS);
    if (!item) return;
    if (!item.file || item.remoteItem) throw error('NOT_FILE');
    const response = await this.graph(itemUrl(item.id), { method: 'DELETE' });
    if (response.status !== 404) checkResponse(response);
    void response.body?.cancel().catch(() => {});
  }
}
