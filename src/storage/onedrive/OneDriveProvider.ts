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
const APP_BOOKS_FOLDER = 'Books';
const ITEM_FIELDS = 'id,name,size,lastModifiedDateTime,eTag,file,folder,remoteItem';
const DOWNLOAD_URL = '@microsoft.graph.downloadUrl';
// PUT /content supports files up to 250 MB; larger uploads use sessions.
// Session slices stay aligned to 320 KiB (10 MiB = 32 x 320 KiB).
const SIMPLE_UPLOAD_LIMIT = 250 * 1024 * 1024;
const UPLOAD_CHUNK_SIZE = 10 * 1024 * 1024;
const MAX_FRAGMENT_FAILURES = 3;
const MAX_SESSION_RECREATIONS = 2;
const STRONG_ETAG = /^"[\x21\x23-\x7e\x80-\xff]*"$/;
const JSON_HEADERS = { 'Content-Type': 'application/json' };

export interface OneDriveProviderOptions {
  sourceId: string;
  displayName: string;
  /** App mode provisions approot/Books and any configured subfolders on first use. */
  booksRoot?: 'app' | 'drive';
  booksSubfolder: string;
  accountId: string;
  getAccessToken: (forceRefresh?: boolean) => Promise<string>;
  canWrite?: boolean;
  /** Single-PUT size limit in bytes; defaults to Graph's 250 MB (test seam). */
  simpleUploadLimitBytes?: number;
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

// Never copy unknown server strings into diagnostics, even if supplied as an error code.
const SAFE_GRAPH_CODES = new Set([
  'InvalidAuthenticationToken',
  'invalidAudience',
  'unauthenticated',
  'invalid_grant',
  'insufficient_claims',
  'accessDenied',
  'Authorization_RequestDenied',
  'itemNotFound',
  'nameAlreadyExists',
  'invalidRequest',
  'quotaLimitReached',
  'activityLimitReached',
]);

function discard(response: Response): void {
  void response.body?.cancel().catch(() => {});
}

function abortableDelay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException('Aborted', 'AbortError'));
    };
    if (signal?.aborted) {
      reject(new DOMException('Aborted', 'AbortError'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === 'AbortError';
}

/**
 * Whether an upload create attempt failed because the name is already taken.
 * Graph reports this as 409 CONFLICT, but it can also surface as 400
 * invalidRequest; callers only treat it as a conflict after probing that a
 * file really exists there.
 */
function isUploadConflict(err: unknown): boolean {
  return (
    err instanceof CloudStorageError &&
    (err.code === 'CONFLICT' || (err.status === 400 && err.rawDetail === 'invalidRequest'))
  );
}

function responseError(status: number, rawDetail?: string): CloudStorageError {
  const code = STATUS_CODES[status] ?? (status >= 500 ? 'SERVER_ERROR' : 'UNKNOWN');
  return new CloudStorageError({ code, status, rawDetail, providerType: 'onedrive' });
}

async function graphErrorCode(response: Response): Promise<string | undefined> {
  try {
    const code = (await response.json())?.error?.code;
    return SAFE_GRAPH_CODES.has(code) ? code : undefined;
  } catch {
    return undefined;
  }
}

function validateBookName(name: string): void {
  // oxlint-disable-next-line no-control-regex -- Reject control bytes in OneDrive names.
  if (name !== name.trim() || /["*<>?|\x00-\x1f\x7f]/.test(name)) throw error('INVALID_PATH');
  encodeSegment(name);
}

function bookWriteParts(path: string): string[] {
  const parts = path.split('/').filter(Boolean);
  parts.forEach(validateBookName);
  return parts;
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
  return typeof item.size === 'number' && Number.isSafeInteger(item.size) && item.size >= 0
    ? item.size
    : undefined;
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
  readonly canWrite: boolean;
  readonly sourceId: string;
  readonly displayName: string;
  private readonly booksSubfolder: string;
  private readonly booksRoot: 'app' | 'drive';
  private readonly simpleUploadLimitBytes: number;
  private readonly fetchFn: typeof fetch;
  private appRootRequest?: Promise<string>;

  constructor(private readonly options: OneDriveProviderOptions) {
    this.booksRoot = options.booksRoot ?? 'drive';
    this.canWrite = this.booksRoot === 'app' || (options.canWrite ?? false);
    this.sourceId = options.sourceId;
    this.displayName = options.displayName;
    const normalizedSubfolder = normalizeRelativePosixPath(options.booksSubfolder);
    if (this.booksRoot === 'app') {
      // The provisioned Books folder is added below the subfolder, so a leading
      // "Books" segment typed by the user selects that folder itself instead
      // of creating Books/Books.
      const segments = normalizedSubfolder.split('/').filter(Boolean);
      this.booksSubfolder =
        segments[0]?.toLowerCase() === 'books' ? segments.slice(1).join('/') : normalizedSubfolder;
    } else {
      this.booksSubfolder = normalizedSubfolder;
    }
    this.simpleUploadLimitBytes = Math.max(
      0,
      options.simpleUploadLimitBytes ?? SIMPLE_UPLOAD_LIMIT
    );
    this.fetchFn = options.fetchFn ?? globalThis.fetch.bind(globalThis);
  }

  getAccountLabel(): string {
    return this.options.accountId;
  }

  getCatalogSourceIdentity(): CatalogSourceIdentity {
    return {
      providerType: this.providerType,
      accountIdOrUrl: this.options.accountId,
      booksSubfolder: this.booksSubfolder,
    };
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

  private async request(operation: string, url: string, init: RequestInit): Promise<Response> {
    init.signal?.throwIfAborted();
    try {
      return await this.fetchFn(url, { cache: 'no-store', credentials: 'omit', ...init });
    } catch (err) {
      if (init.signal?.aborted || (err instanceof Error && err.name === 'AbortError')) throw err;
      console.warn('[OneDrive] Request failed', { operation, code: 'NETWORK_ERROR' });
      throw error('NETWORK_ERROR');
    }
  }

  private async graph(
    operation: string,
    url: string,
    init: RequestInit = {},
    expectedStatus?: number
  ): Promise<Response> {
    const parsed = parseAbsoluteUrl(url);
    if (parsed?.origin !== GRAPH_ORIGIN || parsed.username || parsed.password) {
      throw error('UNKNOWN', undefined, 'Unexpected OneDrive Graph URL');
    }
    init.signal?.throwIfAborted();
    const headers = new Headers(init.headers);
    const send = (token: string) => {
      headers.set('Authorization', `Bearer ${token}`);
      return this.request(operation, url, {
        ...init,
        headers: new Headers(headers),
        redirect: 'error',
      });
    };
    let response = await send(await this.options.getAccessToken());
    if (response.status === 401) {
      const graphCode = await graphErrorCode(response);
      console.warn('[OneDrive] Graph rejected token; retrying with forced refresh', {
        operation,
        status: 401,
        graphCode,
      });
      init.signal?.throwIfAborted();
      let token: string;
      try {
        token = await this.options.getAccessToken(true);
      } catch {
        init.signal?.throwIfAborted();
        console.warn('[OneDrive] Forced token refresh failed', { operation, status: 401 });
        throw responseError(401, graphCode);
      }
      response = await send(token);
    }
    if (!response.ok && response.status !== expectedStatus) {
      const graphCode = await graphErrorCode(response);
      console.warn('[OneDrive] Graph request failed', {
        operation,
        status: response.status,
        graphCode,
      });
      throw responseError(response.status, graphCode);
    }
    return response;
  }

  private async signedRequest(operation: string, url: URL, init: RequestInit): Promise<Response> {
    const response = await this.request(operation, url.href, {
      ...init,
      referrerPolicy: 'no-referrer',
    });
    if (!response.ok) {
      discard(response);
      console.warn('[OneDrive] Signed request failed', { operation, status: response.status });
      throw responseError(response.status);
    }
    return response;
  }

  private bookPath(relativePath: string): string {
    return [this.booksSubfolder, relativePath].filter(Boolean).join('/');
  }

  private async getItem(
    operation: string,
    url: string,
    select: string,
    signal?: AbortSignal
  ): Promise<DriveItem | null> {
    const response = await this.graph(operation, `${url}?$select=${select}`, { signal }, 404);
    if (response.status === 404) {
      discard(response);
      return null;
    }
    return response.json() as Promise<DriveItem>;
  }

  async listDirectory(relativePath: string): Promise<CloudFileEntry[]> {
    const path = normalizeRelativePosixPath(relativePath);
    let children: string;
    if (this.booksRoot === 'app') {
      children = `${await this.bookParent(bookWriteParts(relativePath))}/children`;
    } else {
      const bookPath = this.bookPath(path);
      children = `${itemPath(ROOT, bookPath)}${bookPath ? ':' : ''}/children`;
    }
    const childrenPath = new URL(children).pathname;
    let next = `${children}?$select=${ITEM_FIELDS}`;
    const visited = new Set<string>();
    const entries: CloudFileEntry[] = [];
    while (next) {
      if (visited.has(next))
        throw error('UNKNOWN', undefined, 'OneDrive returned a repeated page URL');
      visited.add(next);
      const response = await this.graph('list books', next);
      const page = (await response.json()) as { value: DriveItem[]; '@odata.nextLink'?: string };
      for (const item of page.value) {
        if (!item.remoteItem && (item.file || item.folder)) entries.push(toEntry(item, path));
      }
      next = page['@odata.nextLink'] ?? '';
      if (next && this.booksRoot === 'app' && parseAbsoluteUrl(next)?.pathname !== childrenPath) {
        throw error('UNKNOWN', undefined, 'Unexpected OneDrive book page URL');
      }
    }
    return entries;
  }

  async getFileMeta(relativePath: string): Promise<CloudFileEntry | null> {
    const path = normalizeRelativePosixPath(relativePath);
    const item = await this.getBookItem('get book metadata', relativePath, ITEM_FIELDS);
    if (!item || item.remoteItem) return null;
    const entry = toEntry(item, '');
    return { ...entry, relativePath: path };
  }

  private async getBookItem(
    operation: string,
    relativePath: string,
    select: string,
    signal?: AbortSignal
  ): Promise<DriveItem | null> {
    if (this.booksRoot === 'drive') {
      const path = this.bookPath(normalizeRelativePosixPath(relativePath));
      return this.getItem(operation, itemPath(ROOT, path), select, signal);
    }
    const parts = bookWriteParts(relativePath);
    const name = parts.pop() ?? '';
    const parent = await this.findBookParent(parts, signal);
    return parent ? this.getItem(operation, itemPath(parent, name), select, signal) : null;
  }

  private async download(
    item: DriveItem,
    options?: RangeDownloadOptions
  ): Promise<RangeDownloadResponse> {
    if (!item.file || item.remoteItem) throw error('NOT_FILE');
    let downloadUrl = item[DOWNLOAD_URL];
    if (!downloadUrl) {
      // Graph can omit the annotation on a path lookup. Use the item's stable ID
      // rather than /content, whose authenticated redirect is blocked by browser CORS.
      const target = itemUrl(item.id);
      const getUrl = async (url: string): Promise<string | undefined> => {
        const response = await this.graph('resolve download URL by ID', url, {
          signal: options?.signal,
        });
        return ((await response.json()) as Pick<DriveItem, typeof DOWNLOAD_URL>)[DOWNLOAD_URL];
      };
      downloadUrl = await getUrl(`${target}?select=id,${DOWNLOAD_URL}`);
      if (!downloadUrl) downloadUrl = await getUrl(target);
    }
    const url = parseAbsoluteUrl(downloadUrl);
    if (url?.protocol !== 'https:' || url.username || url.password) {
      console.warn('[OneDrive] Cannot download file', {
        reason: downloadUrl ? 'invalid_download_url' : 'missing_download_url',
      });
      throw error('UNKNOWN', undefined, 'Invalid OneDrive download URL');
    }
    const range = formatHttpRangeHeader(options);
    const response = await this.signedRequest('download file', url, {
      headers: range ? { Range: range } : undefined,
      signal: options?.signal,
    });
    if (!response.body)
      throw error('NETWORK_ERROR', response.status, 'Missing OneDrive download body');
    const { start, end, totalSize } = parseContentRangeHeader(
      response.headers.get('Content-Range')
    );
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

  async downloadFileRange(
    relativePath: string,
    options?: RangeDownloadOptions
  ): Promise<RangeDownloadResponse> {
    const item = await this.getBookItem(
      'get book download URL',
      relativePath,
      `${ITEM_FIELDS},${DOWNLOAD_URL}`,
      options?.signal
    );
    if (!item) throw error('NOT_FOUND', 404);
    return this.download(item, options);
  }

  async downloadFileStream(
    relativePath: string,
    signal?: AbortSignal
  ): Promise<ReadableStream<Uint8Array>> {
    return (await this.downloadFileRange(relativePath, { signal })).stream;
  }

  private writableBookParts(relativePath: string): string[] {
    if (!this.canWrite) throw error('MISSING_PERMISSIONS');
    return bookWriteParts(relativePath);
  }

  private async findBookParent(parts: string[], signal?: AbortSignal): Promise<string | null> {
    // Validate the raw configured path first: normalization would silently drop
    // '..' segments that must be rejected before any request is made.
    bookWriteParts(this.options.booksSubfolder);
    const configured = bookWriteParts(this.booksSubfolder);
    let parent = ROOT;
    if (this.booksRoot === 'app') {
      signal?.throwIfAborted();
      parent = await this.appRoot();
      for (const part of [APP_BOOKS_FOLDER, ...configured]) {
        parent = await this.ensureChildFolder(parent, part, 'book', signal);
      }
    } else {
      parts = [...configured, ...parts];
    }
    // Resolve each ancestor separately rather than following a shortcut out of the book tree.
    for (const part of parts) {
      const folder = await this.getItem(
        'get book folder',
        itemPath(parent, part),
        ITEM_FIELDS,
        signal
      );
      if (!folder) return null;
      if (!folder.folder || folder.remoteItem) throw error('NOT_FOLDER');
      parent = itemUrl(folder.id);
    }
    return parent;
  }

  private async bookParent(parts: string[], signal?: AbortSignal): Promise<string> {
    const parent = await this.findBookParent(parts, signal);
    if (!parent) throw error('NOT_FOUND', 404);
    return parent;
  }

  async createFolder(parentPath: string, folderName: string): Promise<void> {
    const parts = this.writableBookParts(parentPath);
    validateBookName(folderName);
    const parent = await this.bookParent(parts);
    discard(
      await this.graph('create book folder', `${parent}/children`, {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({
          name: folderName,
          folder: {},
          '@microsoft.graph.conflictBehavior': 'fail',
        }),
      })
    );
  }

  async uploadFile(
    parentPath: string,
    file: File,
    onProgress?: (loaded: number, total: number) => void,
    signal?: AbortSignal
  ): Promise<void> {
    const parts = this.writableBookParts(parentPath);
    validateBookName(file.name);
    signal?.throwIfAborted();
    const parent = await this.bookParent(parts, signal);
    // Create-first: probing the target upfront would 404 on every new file.
    // Only a conflict response triggers the existing-file lookup + replace.
    if (file.size <= this.simpleUploadLimitBytes) {
      const put = (url: string) =>
        this.graph('upload book', url, {
          method: 'PUT',
          headers: { 'Content-Type': file.type || 'application/octet-stream' },
          body: file,
          signal,
        });
      try {
        discard(
          await put(
            `${itemPath(parent, file.name)}:/content?@microsoft.graph.conflictBehavior=fail`
          )
        );
      } catch (err) {
        if (signal?.aborted || isAbortError(err) || !isUploadConflict(err)) throw err;
        const existing = await this.getItem(
          'check book upload target',
          itemPath(parent, file.name),
          ITEM_FIELDS,
          signal
        );
        if (!existing) throw err;
        if (!existing.file || existing.remoteItem) throw error('NOT_FILE');
        discard(await put(`${itemUrl(existing.id)}/content`));
      }
      onProgress?.(file.size, file.size);
      return;
    }
    let created: { id: string; cleanupEtag?: string };
    try {
      created = await this.createEmptyBookFile(parent, file.name, signal);
    } catch (err) {
      if (signal?.aborted || isAbortError(err) || !isUploadConflict(err)) throw err;
      const existing = await this.getItem(
        'check book upload target',
        itemPath(parent, file.name),
        ITEM_FIELDS,
        signal
      );
      if (!existing) throw err;
      if (!existing.file || existing.remoteItem) throw error('NOT_FILE');
      await this.uploadInSession(itemUrl(existing.id), file, onProgress, signal);
      return;
    }

    const target = itemUrl(created.id);
    try {
      await this.uploadInSession(target, file, onProgress, signal);
    } catch (err) {
      if (created.cleanupEtag) {
        // If another client changed the file or the final fragment committed
        // before its response failed, the original eTag no longer matches.
        void this.graph(
          'clean up empty upload target',
          target,
          {
            method: 'DELETE',
            headers: { 'If-Match': created.cleanupEtag },
          },
          412
        ).then(discard, () => {});
      }
      throw err;
    }
  }

  /**
   * Creates the target file empty so its upload session can be opened by item
   * ID. Graph rejects session creation addressed by file-name path (400
   * invalidRequest on personal drives in every tested form: items/{parentId}
   * or root:/... paths, with 'fail' or 'rename'), while POSTing the item to
   * the parent's children collection (the same call folder creation uses)
   * works. The session then replaces the empty file's content.
   */
  private async createEmptyBookFile(
    parent: string,
    fileName: string,
    signal?: AbortSignal
  ): Promise<{ id: string; cleanupEtag?: string }> {
    const response = await this.graph('create book file', `${parent}/children`, {
      method: 'POST',
      headers: JSON_HEADERS,
      signal,
      body: JSON.stringify({
        name: fileName,
        file: {},
        '@microsoft.graph.conflictBehavior': 'fail',
      }),
    });
    const created = (await response.json().catch(() => null)) as DriveItem | null;
    if (typeof created?.id === 'string' && created.id) {
      const confirmedPlaceholder =
        response.status === 201 &&
        created.name === fileName &&
        created.file &&
        !created.folder &&
        !created.remoteItem &&
        created.size === 0 &&
        typeof created.eTag === 'string' &&
        STRONG_ETAG.test(created.eTag);
      return { id: created.id, cleanupEtag: confirmedPlaceholder ? created.eTag : undefined };
    }
    const probed = await this.getItem(
      'check created book file',
      itemPath(parent, fileName),
      ITEM_FIELDS,
      signal
    );
    if (!probed?.id)
      throw error('UNKNOWN', undefined, 'Created book file was not returned by Graph');
    return { id: probed.id };
  }

  private async createUploadSession(target: string, signal?: AbortSignal): Promise<URL> {
    const session = await this.graph('create upload session', `${target}/createUploadSession`, {
      method: 'POST',
      headers: JSON_HEADERS,
      signal,
      body: JSON.stringify({ item: { '@microsoft.graph.conflictBehavior': 'replace' } }),
    });
    const { uploadUrl } = (await session.json()) as { uploadUrl?: string };
    const url = parseAbsoluteUrl(uploadUrl);
    if (url?.protocol !== 'https:' || url.username || url.password) {
      throw error('UNKNOWN', undefined, 'Invalid OneDrive upload URL');
    }
    return url;
  }

  private async uploadSessionNextOffset(url: URL, signal?: AbortSignal): Promise<number | null> {
    const response = await this.signedRequest('get upload session status', url, {
      method: 'GET',
      signal,
    });
    const body = (await response.json().catch(() => null)) as {
      nextExpectedRanges?: unknown;
    } | null;
    discard(response);
    const range = Array.isArray(body?.nextExpectedRanges) ? body.nextExpectedRanges[0] : undefined;
    if (typeof range !== 'string') return null;
    const start = Number.parseInt(range.split('-', 1)[0] ?? '', 10);
    return Number.isSafeInteger(start) && start >= 0 ? start : null;
  }

  private async uploadInSession(
    target: string,
    file: File,
    onProgress?: (loaded: number, total: number) => void,
    signal?: AbortSignal
  ): Promise<void> {
    let url = await this.createUploadSession(target, signal);
    let completed = false;
    let start = 0;
    let failures = 0;
    let recreations = 0;
    try {
      while (start < file.size) {
        signal?.throwIfAborted();
        const end = Math.min(start + UPLOAD_CHUNK_SIZE, file.size);
        let response: Response;
        try {
          // Fetch derives Content-Length from the Blob; browsers forbid setting it explicitly.
          response = await this.signedRequest('upload fragment', url, {
            method: 'PUT',
            signal,
            redirect: 'error',
            headers: { 'Content-Range': `bytes ${start}-${end - 1}/${file.size}` },
            body: file.slice(start, end),
          });
        } catch (err) {
          if (signal?.aborted || isAbortError(err)) throw err;
          const status = err instanceof CloudStorageError ? err.status : undefined;
          const code = err instanceof CloudStorageError ? err.code : undefined;
          // Graph best practice: retry/resume fragments after 5xx or network
          // failures, and resync via nextExpectedRanges after a 416 (the server
          // already holds this fragment). A 404 from either request means the
          // session expired, so recreate it and restart the file.
          let nextOffset: number | null = null;
          let sessionGone = status === 404;
          if (!sessionGone) {
            const retryable =
              code === 'NETWORK_ERROR' || status === 416 || (status !== undefined && status >= 500);
            if (!retryable || failures >= MAX_FRAGMENT_FAILURES) throw err;
            failures++;
            await abortableDelay(250 * 2 ** (failures - 1), signal);
            try {
              nextOffset = await this.uploadSessionNextOffset(url, signal);
            } catch (statusErr) {
              if (signal?.aborted || isAbortError(statusErr)) throw statusErr;
              sessionGone = statusErr instanceof CloudStorageError && statusErr.status === 404;
            }
          }
          if (sessionGone) {
            if (recreations >= MAX_SESSION_RECREATIONS) throw err;
            recreations++;
            failures = 0;
            start = 0;
            url = await this.createUploadSession(target, signal);
            continue;
          }
          if (nextOffset !== null && nextOffset < file.size) start = nextOffset;
          continue;
        }
        discard(response);
        const final = end === file.size;
        if (final ? response.status !== 200 && response.status !== 201 : response.status !== 202) {
          throw error('UNKNOWN', response.status, 'Unexpected OneDrive upload fragment status');
        }
        completed = final;
        failures = 0;
        start = end;
        onProgress?.(end, file.size);
      }
    } finally {
      if (!completed) {
        // Use a separate request so cancellation still works after the upload signal aborts.
        void this.signedRequest('cancel upload session', url, {
          method: 'DELETE',
          redirect: 'error',
        }).then(discard, () => {});
      }
    }
  }

  private async bookMutationTarget(parts: string[], isFolder: boolean): Promise<string> {
    const name = parts.pop();
    if (!name) throw error('INVALID_PATH'); // Never rename or delete the configured source root.
    const parent = await this.bookParent(parts);
    const item = await this.getItem(
      'get book mutation target',
      itemPath(parent, name),
      ITEM_FIELDS
    );
    if (!item) throw error('NOT_FOUND', 404);
    if (item.remoteItem || !(isFolder ? item.folder : item.file))
      throw error(isFolder ? 'NOT_FOLDER' : 'NOT_FILE');
    return itemUrl(item.id);
  }

  async renameEntry(entryPath: string, newName: string, isFolder: boolean): Promise<void> {
    const parts = this.writableBookParts(entryPath);
    validateBookName(newName);
    discard(
      await this.graph('rename book entry', await this.bookMutationTarget(parts, isFolder), {
        method: 'PATCH',
        headers: JSON_HEADERS,
        body: JSON.stringify({ name: newName }),
      })
    );
  }

  async deleteEntry(entryPath: string, isFolder: boolean): Promise<void> {
    const parts = this.writableBookParts(entryPath);
    discard(
      await this.graph('delete book entry', await this.bookMutationTarget(parts, isFolder), {
        method: 'DELETE',
      })
    );
  }

  private syncPath(relativePath: string): string[] {
    const parts = normalizeRelativePosixPath(relativePath).split('/');
    // Validate before looking up (which can provision) the app folder.
    parts.forEach(encodeSegment);
    return parts;
  }

  private appRoot(): Promise<string> {
    // GET provisions approot on first access. Share only the in-flight request so
    // a recreated app folder is picked up on the next operation.
    return (this.appRootRequest ??= this.graph('open app folder', `${DRIVE}/special/approot`)
      .then(async (response) => {
        const root = (await response.json()) as DriveItem;
        if (!root.folder || root.remoteItem) throw error('NOT_FOLDER');
        return itemUrl(root.id);
      })
      .finally(() => {
        this.appRootRequest = undefined;
      }));
  }

  async readSyncFile(relativePath: string): Promise<Uint8Array | null> {
    const path = this.syncPath(relativePath).join('/');
    const item = await this.getItem(
      'get sync download URL',
      itemPath(await this.appRoot(), path),
      `${ITEM_FIELDS},${DOWNLOAD_URL}`
    );
    if (!item) return null;
    const { stream } = await this.download(item);
    return new Uint8Array(await new Response(stream).arrayBuffer());
  }

  private async ensureChildFolder(
    parent: string,
    name: string,
    kind: 'book' | 'sync',
    signal?: AbortSignal
  ): Promise<string> {
    const path = itemPath(parent, name);
    let folder = await this.getItem(`get ${kind} folder`, path, ITEM_FIELDS, signal);
    if (!folder) {
      const response = await this.graph(
        `create ${kind} folder`,
        `${parent}/children`,
        {
          method: 'POST',
          headers: JSON_HEADERS,
          body: JSON.stringify({ name, folder: {}, '@microsoft.graph.conflictBehavior': 'fail' }),
          signal,
        },
        409
      );
      if (response.status === 409) {
        // Another device may have created the same path after our lookup.
        discard(response);
        folder = await this.getItem(`get ${kind} folder`, path, ITEM_FIELDS, signal);
        if (!folder) throw error('CONFLICT', 409);
      } else {
        folder = (await response.json()) as DriveItem;
      }
    }
    if (!folder.folder || folder.remoteItem) throw error('NOT_FOLDER');
    return itemUrl(folder.id);
  }

  private async syncWriteTarget(relativePath: string): Promise<string> {
    const parts = this.syncPath(relativePath);
    const name = parts.pop()!;
    let parent = await this.appRoot();
    for (const folder of parts) parent = await this.ensureChildFolder(parent, folder, 'sync');
    return `${itemPath(parent, name)}:/content`;
  }

  async createSyncFile(
    relativePath: string,
    data: Uint8Array,
    contentType = 'application/octet-stream'
  ): Promise<void> {
    const target = await this.syncWriteTarget(relativePath);
    // Graph's driveItem conflictBehavior query option overrides the default PUT replace.
    discard(
      await this.graph('create sync file', `${target}?@microsoft.graph.conflictBehavior=fail`, {
        method: 'PUT',
        headers: { 'Content-Type': contentType },
        body: new Uint8Array(data),
      })
    );
  }

  async writeSyncFile(
    relativePath: string,
    data: Uint8Array,
    contentType = 'application/octet-stream'
  ): Promise<void> {
    const target = await this.syncWriteTarget(relativePath);
    const response = await this.graph('write sync file', target, {
      method: 'PUT',
      headers: { 'Content-Type': contentType },
      body: new Uint8Array(data),
    });
    discard(response);
  }

  async deleteSyncFile(relativePath: string): Promise<void> {
    const path = this.syncPath(relativePath).join('/');
    const item = await this.getItem(
      'get sync file for deletion',
      itemPath(await this.appRoot(), path),
      ITEM_FIELDS
    );
    if (!item) return;
    if (!item.file || item.remoteItem) throw error('NOT_FILE');
    discard(await this.graph('delete sync file', itemUrl(item.id), { method: 'DELETE' }, 404));
  }
}
