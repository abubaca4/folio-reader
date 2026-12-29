import { CloudStorageError } from '@/storage/errors';
import {
  type BookSourceProvider,
  type CatalogSourceIdentity,
  type CloudFileEntry,
  type RangeDownloadOptions,
  type RangeDownloadResponse,
  type SyncProvider,
  normalizeRelativePosixPath,
} from '@/storage/providers';
import { download } from './download';
import {
  discard,
  DRIVE,
  error,
  isAbortError,
  OneDriveGraph,
  parseAbsoluteUrl,
  ROOT,
} from './graph';
import {
  bookWriteParts,
  DOWNLOAD_URL,
  type DriveItem,
  encodeSegment,
  ITEM_FIELDS,
  itemPath,
  itemUrl,
  toEntry,
  validateBookName,
} from './items';
import { OneDriveUploadSession } from './uploadSession';

const APP_BOOKS_FOLDER = 'Books';
// PUT /content supports files up to 250 MB; larger uploads use sessions.
const SIMPLE_UPLOAD_LIMIT = 250 * 1024 * 1024;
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

export class OneDriveProvider implements BookSourceProvider, SyncProvider {
  readonly providerType = 'onedrive';
  readonly canWrite: boolean;
  readonly sourceId: string;
  readonly displayName: string;
  private readonly booksSubfolder: string;
  private readonly booksRoot: 'app' | 'drive';
  private readonly simpleUploadLimitBytes: number;
  private readonly api: OneDriveGraph;
  private readonly uploadSession: OneDriveUploadSession;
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
    this.api = new OneDriveGraph(options.fetchFn ?? globalThis.fetch.bind(globalThis), (...args) =>
      options.getAccessToken(...args)
    );
    this.uploadSession = new OneDriveUploadSession(this.api);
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

  private bookPath(relativePath: string): string {
    return [this.booksSubfolder, relativePath].filter(Boolean).join('/');
  }

  private async getItem(
    operation: string,
    url: string,
    select: string,
    signal?: AbortSignal
  ): Promise<DriveItem | null> {
    const response = await this.api.graph(operation, `${url}?$select=${select}`, { signal }, 404);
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
      const response = await this.api.graph('list books', next);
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
    return download(this.api, item, options);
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
      await this.api.graph('create book folder', `${parent}/children`, {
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
    const getConflictingTarget = async (err: unknown) => {
      if (signal?.aborted || isAbortError(err) || !isUploadConflict(err)) throw err;
      const existing = await this.getItem(
        'check book upload target',
        itemPath(parent, file.name),
        ITEM_FIELDS,
        signal
      );
      if (!existing) throw err;
      if (!existing.file || existing.remoteItem) throw error('NOT_FILE');
      return existing;
    };

    // Create-first: probing the target upfront would 404 on every new file.
    // Only a conflict response triggers the existing-file lookup + replace.
    if (file.size <= this.simpleUploadLimitBytes) {
      const put = (url: string) =>
        this.api.graph('upload book', url, {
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
        const existing = await getConflictingTarget(err);
        discard(await put(`${itemUrl(existing.id)}/content`));
      }
      onProgress?.(file.size, file.size);
      return;
    }
    let created: { id: string; cleanupEtag?: string };
    try {
      created = await this.createEmptyBookFile(parent, file.name, signal);
    } catch (err) {
      const existing = await getConflictingTarget(err);
      await this.uploadSession.upload(itemUrl(existing.id), file, onProgress, signal);
      return;
    }

    const target = itemUrl(created.id);
    try {
      await this.uploadSession.upload(target, file, onProgress, signal);
    } catch (err) {
      if (created.cleanupEtag) {
        // If another client changed the file or the final fragment committed
        // before its response failed, the original eTag no longer matches.
        void this.api
          .graph(
            'clean up empty upload target',
            target,
            {
              method: 'DELETE',
              headers: { 'If-Match': created.cleanupEtag },
            },
            412
          )
          .then(discard, () => {});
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
    const response = await this.api.graph('create book file', `${parent}/children`, {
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
      await this.api.graph('rename book entry', await this.bookMutationTarget(parts, isFolder), {
        method: 'PATCH',
        headers: JSON_HEADERS,
        body: JSON.stringify({ name: newName }),
      })
    );
  }

  async deleteEntry(entryPath: string, isFolder: boolean): Promise<void> {
    const parts = this.writableBookParts(entryPath);
    discard(
      await this.api.graph('delete book entry', await this.bookMutationTarget(parts, isFolder), {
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
    return (this.appRootRequest ??= this.api
      .graph('open app folder', `${DRIVE}/special/approot`)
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
    const { stream } = await download(this.api, item);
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
      const response = await this.api.graph(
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
      await this.api.graph('create sync file', `${target}?@microsoft.graph.conflictBehavior=fail`, {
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
    const response = await this.api.graph('write sync file', target, {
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
    discard(await this.api.graph('delete sync file', itemUrl(item.id), { method: 'DELETE' }, 404));
  }
}
