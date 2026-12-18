import { type CloudErrorCode, CloudStorageError } from '@/storage/errors';
import {
  type BookSourceProvider,
  type CatalogSourceIdentity,
  type CloudFileEntry,
  formatHttpRangeHeader,
  formatSourceUri,
  joinRelativePosixPath,
  normalizeRelativePosixPath,
  parseContentRangeHeader,
  type RangeDownloadOptions,
  type RangeDownloadResponse,
  type SyncFileMeta,
  type SyncProvider,
  validateCloudEntryName,
  webDavAccountLabel,
} from '@/storage/providers';
import {
  isBlockedMixedContentWebDavUrl,
  type WebDavAuthConfig,
  type WebDavProviderOptions,
} from './types';

export type { WebDavAuthConfig, WebDavProviderOptions };

const DEFAULT_SYNC_DIR = '.cloudreader';
// RFC 9110 entity-tag grammar, excluding weak validators, lists and the wildcard.
const STRONG_ETAG = /^"[\x21\x23-\x7e\x80-\xff]*"$/;
const PROPFIND_BODY = `<?xml version="1.0" encoding="utf-8" ?>
<d:propfind xmlns:d="DAV:">
  <d:prop>
    <d:resourcetype/>
    <d:getcontentlength/>
    <d:getlastmodified/>
    <d:getetag/>
  </d:prop>
</d:propfind>`;

export class WebDavApiError extends CloudStorageError {
  constructor(
    message: string,
    status: number,
    code: CloudErrorCode = 'UNKNOWN',
    rawDetail?: string
  ) {
    super({
      code,
      providerType: 'webdav',
      status,
      rawDetail,
      message,
    });
    this.name = 'WebDavApiError';
  }
}

export function mapWebDavErrorCode(status: number): CloudErrorCode {
  if (status === 401) return 'AUTH_EXPIRED';
  if (status === 403 || status === 405) return 'MISSING_PERMISSIONS';
  if (status === 404) return 'NOT_FOUND';
  if (status === 409 || status === 412) return 'CONFLICT';
  if (status === 413) return 'PAYLOAD_TOO_LARGE';
  if (status === 429) return 'RATE_LIMITED';
  if (status === 507) return 'INSUFFICIENT_SPACE';
  if (status >= 500 && status <= 599) return 'SERVER_ERROR';
  if (status === 0) return 'NETWORK_ERROR';
  return 'UNKNOWN';
}

export function encodeUtf8Base64(value: string): string {
  const bytes = new TextEncoder().encode(value);
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary);
}

function decodeUriSegmentSafe(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

function decodePathname(rawPathname: string): string {
  const trimmed = rawPathname.replace(/\/+$/, '');
  if (!trimmed) return '';
  return trimmed
    .split('/')
    .map((seg) => decodeUriSegmentSafe(seg))
    .join('/');
}

function encodeRelativeSegments(relPosixPath: string): string {
  const norm = normalizeRelativePosixPath(relPosixPath);
  if (!norm) return '';
  return norm
    .split('/')
    .filter(Boolean)
    .map((seg) => encodeURIComponent(seg))
    .join('/');
}

function xmlLocalName(el: Element): string {
  const raw = el.localName || el.tagName || '';
  const colonIdx = raw.indexOf(':');
  return (colonIdx >= 0 ? raw.slice(colonIdx + 1) : raw).toLowerCase();
}

function findDirectChildByLocalName(parent: Element, targetLocalName: string): Element | null {
  for (let i = 0; i < parent.childNodes.length; i++) {
    const node = parent.childNodes[i];
    if (node && node.nodeType === 1 && xmlLocalName(node as Element) === targetLocalName) {
      return node as Element;
    }
  }
  return null;
}

function findDirectChildrenByLocalName(parent: Element, targetLocalName: string): Element[] {
  const out: Element[] = [];
  for (let i = 0; i < parent.childNodes.length; i++) {
    const node = parent.childNodes[i];
    if (node && node.nodeType === 1 && xmlLocalName(node as Element) === targetLocalName) {
      out.push(node as Element);
    }
  }
  return out;
}

function findDescendantByLocalName(root: Element, targetLocalName: string): Element | null {
  for (let i = 0; i < root.childNodes.length; i++) {
    const node = root.childNodes[i];
    if (!node || node.nodeType !== 1) continue;
    const el = node as Element;
    if (xmlLocalName(el) === targetLocalName) return el;
    const nested = findDescendantByLocalName(el, targetLocalName);
    if (nested) return nested;
  }
  return null;
}

function normalizeEtag(raw: string | null | undefined): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim().replace(/^W\//i, '').replace(/^"|"$/g, '').trim();
  return trimmed || undefined;
}

function parseTimestampMs(raw: string | null | undefined): number {
  if (!raw) return 0;
  const ms = Date.parse(raw.trim());
  return Number.isFinite(ms) ? ms : 0;
}

function normalizeDecodedCollectionPath(path: string): string {
  const trimmed = path.replace(/\/+$/, '');
  return trimmed || '/';
}

function parseSizeBytes(raw: string | null | undefined): number {
  if (!raw) return 0;
  const parsed = Number.parseInt(raw.trim(), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

function parsePropfindXmlResponses(params: {
  xmlText: string;
  requestUrl: string;
  booksRootDecodedPath: string;
  queriedDecodedPath: string;
  skipQueriedSelf: boolean;
  requireResourceType?: boolean;
}): CloudFileEntry[] {
  if (typeof DOMParser === 'undefined') {
    throw new WebDavApiError('DOMParser is unavailable for WebDAV PROPFIND parsing', 0, 'UNKNOWN');
  }
  const doc = new DOMParser().parseFromString(params.xmlText, 'text/xml');
  const root = doc.documentElement;
  if (
    !root ||
    xmlLocalName(root) !== 'multistatus' ||
    findDescendantByLocalName(root, 'parsererror')
  ) {
    throw new WebDavApiError('Invalid WebDAV PROPFIND response', 0, 'UNKNOWN');
  }
  const responses = findDirectChildrenByLocalName(root, 'response');

  const out: CloudFileEntry[] = [];
  const rootPrefix = params.booksRootDecodedPath ? `${params.booksRootDecodedPath}/` : '/';

  for (const respEl of responses) {
    const hrefEl =
      findDirectChildByLocalName(respEl, 'href') ?? findDescendantByLocalName(respEl, 'href');
    const rawHref = hrefEl?.textContent?.trim();
    if (!rawHref) {
      if (params.requireResourceType) {
        throw new WebDavApiError(
          'WebDAV PROPFIND response is missing a resource URL',
          0,
          'UNKNOWN'
        );
      }
      continue;
    }

    let hrefPathname = '';
    try {
      const resolved = new URL(rawHref, params.requestUrl);
      hrefPathname = decodePathname(resolved.pathname);
    } catch {
      hrefPathname = decodePathname(rawHref);
    }

    if (params.skipQueriedSelf && hrefPathname === params.queriedDecodedPath) {
      continue;
    }

    let relativePath = '';
    if (hrefPathname.startsWith(rootPrefix)) {
      relativePath = hrefPathname.slice(rootPrefix.length);
    } else if (
      rootPrefix !== '/' &&
      hrefPathname.toLowerCase().startsWith(rootPrefix.toLowerCase())
    ) {
      relativePath = hrefPathname.slice(rootPrefix.length);
    } else if (!params.booksRootDecodedPath && hrefPathname.startsWith('/')) {
      relativePath = hrefPathname.slice(1);
    } else if (hrefPathname === params.booksRootDecodedPath) {
      relativePath = '';
    } else {
      continue;
    }

    relativePath = normalizeRelativePosixPath(relativePath);
    if (!relativePath && params.skipQueriedSelf) {
      continue;
    }

    let isFolder = false;
    let hasResourceType = false;
    let size = 0;
    let mtime = 0;
    let eTag: string | undefined;

    const propstats = findDirectChildrenByLocalName(respEl, 'propstat');
    const validProps: Element[] = [];
    if (propstats.length > 0) {
      for (const ps of propstats) {
        const statusEl = findDirectChildByLocalName(ps, 'status');
        const statusText = statusEl?.textContent?.trim() ?? '';
        if (statusText && !/\s2\d\d\b/.test(statusText)) {
          continue;
        }
        const propEl = findDirectChildByLocalName(ps, 'prop');
        if (propEl) validProps.push(propEl);
      }
    } else {
      const propEl = findDescendantByLocalName(respEl, 'prop');
      if (propEl) validProps.push(propEl);
    }

    for (const propEl of validProps) {
      const resTypeEl = findDirectChildByLocalName(propEl, 'resourcetype');
      if (resTypeEl) {
        hasResourceType = true;
        if (findDirectChildByLocalName(resTypeEl, 'collection')) {
          isFolder = true;
        }
      }
      const contentTypeEl = findDirectChildByLocalName(propEl, 'getcontenttype');
      if (contentTypeEl?.textContent?.toLowerCase().includes('unix-directory')) {
        isFolder = true;
        hasResourceType = true;
      }
      const lenEl = findDirectChildByLocalName(propEl, 'getcontentlength');
      if (lenEl?.textContent) {
        size = parseSizeBytes(lenEl.textContent);
      }
      const modEl = findDirectChildByLocalName(propEl, 'getlastmodified');
      if (modEl?.textContent) {
        const parsedMs = parseTimestampMs(modEl.textContent);
        if (parsedMs > 0) mtime = parsedMs;
      }
      const etagEl = findDirectChildByLocalName(propEl, 'getetag');
      if (etagEl?.textContent) {
        eTag = normalizeEtag(etagEl.textContent);
      }
    }
    const responseStatus = findDirectChildByLocalName(respEl, 'status')?.textContent?.trim();
    if (
      params.requireResourceType &&
      (!hasResourceType || (responseStatus && !/\s2\d\d\b/.test(responseStatus)))
    ) {
      throw new WebDavApiError('WebDAV PROPFIND did not verify the resource type', 0, 'UNKNOWN');
    }

    const name = relativePath.split('/').pop() || relativePath || '/';
    out.push({
      id: hrefPathname || relativePath,
      name,
      relativePath,
      isFolder,
      size: isFolder ? 0 : size,
      mtime,
      eTag,
    });
  }

  return out;
}

function readStreamFallbackFromResponse(response: Response): ReadableStream<Uint8Array> {
  if (response.body) {
    return response.body;
  }
  return new ReadableStream<Uint8Array>({
    async start(controller) {
      try {
        const buf = new Uint8Array(await response.arrayBuffer());
        if (buf.byteLength > 0) {
          controller.enqueue(buf);
        }
        controller.close();
      } catch (err) {
        controller.error(err);
      }
    },
  });
}

export class WebDavProvider implements BookSourceProvider, SyncProvider {
  readonly sourceId: string;
  readonly providerType = 'webdav' as const;
  readonly displayName: string;
  readonly canWrite: boolean;

  private readonly normalizedBaseUrl: string;
  private readonly basePathnameDecoded: string;
  private readonly booksRootPath: string;
  private readonly syncFolder: string;
  private readonly auth: WebDavAuthConfig;
  private readonly fetchFn: typeof fetch;
  private readonly ensuredFolders = new Set<string>();

  constructor(options: WebDavProviderOptions) {
    const cleanedBase = options.baseUrl.trim().replace(/\/+$/, '');
    const parsed = new URL(cleanedBase);
    this.normalizedBaseUrl = cleanedBase;
    this.basePathnameDecoded = decodePathname(parsed.pathname);
    this.sourceId = options.sourceId?.trim() || 'webdav:default';
    this.displayName = options.displayName?.trim() || parsed.host || 'WebDAV';
    this.booksRootPath = normalizeRelativePosixPath(options.booksRootPath ?? '');
    this.syncFolder =
      normalizeRelativePosixPath(options.syncFolder ?? DEFAULT_SYNC_DIR) || DEFAULT_SYNC_DIR;
    this.auth = options.auth ?? { type: 'none' };
    this.canWrite = !options.readOnly;
    this.fetchFn = options.fetchFn ?? ((...args) => globalThis.fetch(...args));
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

  private getAuthHeaders(): Record<string, string> {
    if (this.auth.type === 'basic') {
      const encoded = encodeUtf8Base64(`${this.auth.username}:${this.auth.password}`);
      return { Authorization: `Basic ${encoded}` };
    }
    if (this.auth.type === 'bearer' && this.auth.token.trim()) {
      return { Authorization: `Bearer ${this.auth.token.trim()}` };
    }
    return {};
  }

  private buildBooksUrl(relativePath: string, asCollection = false): string {
    const combined = [this.booksRootPath, normalizeRelativePosixPath(relativePath)]
      .filter(Boolean)
      .join('/');
    const encoded = encodeRelativeSegments(combined);
    const url = encoded ? `${this.normalizedBaseUrl}/${encoded}` : this.normalizedBaseUrl;
    return asCollection ? `${url}/` : url;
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

  private async performFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    if (isBlockedMixedContentWebDavUrl(this.normalizedBaseUrl)) {
      throw new WebDavApiError(
        'Blocked insecure HTTP WebDAV URL from HTTPS origin',
        0,
        'MIXED_CONTENT',
        this.normalizedBaseUrl
      );
    }
    try {
      const method = (init?.method ?? 'GET').toUpperCase();
      const shouldBypassHttpCache =
        init?.cache === undefined &&
        (method === 'PROPFIND' || method === 'HEAD' || method === 'GET');
      return await this.fetchFn(
        input,
        shouldBypassHttpCache ? { ...init, cache: 'no-store' } : init
      );
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') {
        throw err;
      }
      const raw = err instanceof Error ? err.message : String(err);
      console.warn('[WebDavProvider] Network/CORS request failed:', raw);
      throw new WebDavApiError('WebDAV network request failed', 0, 'NETWORK_ERROR', raw);
    }
  }

  private async buildHttpError(response: Response, context: string): Promise<WebDavApiError> {
    let rawDetail = `HTTP ${response.status}`;
    try {
      const text = await response.text();
      if (text) {
        rawDetail = `${response.status}: ${text.slice(0, 300)}`;
      }
    } catch {
      // Ignore body read failures.
    }
    const code = mapWebDavErrorCode(response.status);
    console.error(`[WebDavProvider] ${context}:`, { status: response.status, code, rawDetail });
    return new WebDavApiError(
      `WebDAV ${context} failed (${response.status})`,
      response.status,
      code,
      rawDetail
    );
  }

  /**
   * Lists the parent collection (`PROPFIND Depth: 1`) of `collectionUrl`.
   * Returns `null` when the listing is indeterminate (non-207 response, network
   * failure, or unparsable body) so callers can fall back to the legacy MKCOL
   * attempt, which tolerates an already-existing collection via 405.
   */
  private async listParentCollectionEntries(
    collectionUrl: string
  ): Promise<CloudFileEntry[] | null> {
    const collUrl = new URL(collectionUrl);
    const collectionPath = collUrl.pathname.replace(/\/+$/, '');
    const parentPath = collectionPath.slice(0, collectionPath.lastIndexOf('/') + 1);
    const parentUrl = `${collUrl.origin}${parentPath}`;

    let response: Response;
    try {
      response = await this.performFetch(parentUrl, this.collectionPropfindInit('1'));
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') throw err;
      return null;
    }
    if (!response.ok && response.status !== 207) {
      return null;
    }
    try {
      const decodedParent = normalizeDecodedCollectionPath(decodePathname(parentPath));
      const self = (entry: CloudFileEntry) =>
        normalizeDecodedCollectionPath(entry.id) === decodedParent;
      const entries = parsePropfindXmlResponses({
        xmlText: await response.text(),
        requestUrl: parentUrl,
        booksRootDecodedPath: decodedParent === '/' ? '' : decodedParent,
        queriedDecodedPath: decodedParent,
        skipQueriedSelf: false,
        requireResourceType: true,
      });
      return entries.find(self)?.isFolder ? entries.filter((entry) => !self(entry)) : null;
    } catch {
      return null;
    }
  }

  /**
   * Whether the parent listing verifies the target as a collection, a file
   * or absent. Return null when the listing cannot establish the result.
   * Listing the (existing) parent instead of probing the collection itself
   * keeps both the exists and absent cases free of error-status requests.
   */
  private async collectionExistsInParentListing(
    collectionUrl: string
  ): Promise<boolean | 'file' | null> {
    const entries = await this.listParentCollectionEntries(collectionUrl);
    if (!entries) return null;
    const target = normalizeDecodedCollectionPath(decodePathname(new URL(collectionUrl).pathname));
    const entry = entries.find(
      (candidate) => normalizeDecodedCollectionPath(candidate.id) === target
    );
    if (!entry) return false;
    return entry.isFolder ? true : 'file';
  }

  private collectionPropfindInit(depth: '0' | '1'): RequestInit {
    return {
      method: 'PROPFIND',
      headers: {
        ...this.getAuthHeaders(),
        Depth: depth,
        'Content-Type': 'application/xml; charset=utf-8',
      },
      body: PROPFIND_BODY,
    };
  }

  private async probeCollection(
    url: string,
    kind: 'base' | 'subfolder' = 'subfolder'
  ): Promise<boolean> {
    const response = await this.performFetch(url, this.collectionPropfindInit('0'));
    if (response.status === 404 && kind === 'subfolder') return false;
    if (!response.ok) throw await this.buildHttpError(response, `testConnection(${kind})`);
    const decodedPath = decodePathname(new URL(url).pathname);
    const target = normalizeDecodedCollectionPath(decodedPath);
    const entries = parsePropfindXmlResponses({
      xmlText: await response.text(),
      requestUrl: url,
      booksRootDecodedPath: target === '/' ? '' : target,
      queriedDecodedPath: decodedPath,
      skipQueriedSelf: false,
      requireResourceType: true,
    });
    const entry = entries.find(
      (candidate) => normalizeDecodedCollectionPath(candidate.id) === target
    );
    if (!entry?.isFolder) {
      throw new WebDavApiError(
        'The WebDAV path is not a verified collection',
        response.status,
        'INVALID_PATH'
      );
    }
    return true;
  }

  private async booksCollectionExists(url: string): Promise<boolean> {
    const listed = await this.collectionExistsInParentListing(url);
    if (listed === 'file') {
      throw new WebDavApiError('The WebDAV books path refers to a file', 409, 'INVALID_PATH');
    }
    return listed ?? this.probeCollection(url);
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

  async isAuthenticated(): Promise<boolean> {
    return Boolean(this.normalizedBaseUrl);
  }

  async authenticate(): Promise<void> {
    await this.testConnection();
  }

  async logout(): Promise<void> {
    this.ensuredFolders.clear();
  }

  /**
   * Two-step connection verification:
   * 1. Probes base WebDAV URL (`PROPFIND Depth: 0` with trailing `/`).
   * 2. If `booksRootPath` is set, checks the parent listing first and only
   *    `MKCOL`s the segments that are actually missing (reporting a clear
   *    `SUBFOLDER_CREATE_FAILED` error on read-only `403` failures).
   */
  async testConnection(): Promise<void> {
    await this.probeCollection(this.buildBaseRootCollectionUrl(), 'base');

    if (!this.booksRootPath) {
      return;
    }

    const subfolderUrl = this.buildSubpathCollectionUrl(this.booksRootPath);
    if (await this.booksCollectionExists(subfolderUrl)) return;

    const segments = this.booksRootPath.split('/').filter(Boolean);
    for (let i = 0; i < segments.length; i++) {
      const prefix = segments.slice(0, i + 1).join('/');
      const mkUrl = this.buildSubpathCollectionUrl(prefix);
      if (mkUrl !== subfolderUrl && (await this.booksCollectionExists(mkUrl))) continue;
      const mkResp = await this.performFetch(mkUrl, {
        method: 'MKCOL',
        headers: this.getAuthHeaders(),
      });
      if (mkResp.ok) continue;
      if (mkResp.status === 405 && (await this.probeCollection(mkUrl))) continue;
      if (mkResp.status === 403 || mkResp.status === 405 || mkResp.status === 409) {
        throw new WebDavApiError(
          `Unable to create WebDAV subfolder "${this.booksRootPath}" (${mkResp.status})`,
          mkResp.status,
          'SUBFOLDER_CREATE_FAILED',
          `MKCOL ${mkResp.status}`
        );
      }
      throw await this.buildHttpError(mkResp, `testConnection(MKCOL ${prefix})`);
    }
  }

  // -------------------- BookSourceProvider --------------------

  async listDirectory(relativePath: string): Promise<CloudFileEntry[]> {
    const url = this.buildBooksUrl(relativePath, true);
    const response = await this.performFetch(url, {
      method: 'PROPFIND',
      headers: {
        ...this.getAuthHeaders(),
        Depth: '1',
        'Content-Type': 'application/xml; charset=utf-8',
      },
      body: PROPFIND_BODY,
    });

    if (!response.ok && response.status !== 207) {
      throw await this.buildHttpError(response, 'listDirectory');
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

    const response = await this.performFetch(url, {
      method: 'PROPFIND',
      headers: {
        ...this.getAuthHeaders(),
        Depth: '0',
        'Content-Type': 'application/xml; charset=utf-8',
      },
      body: PROPFIND_BODY,
    });

    if (response.status === 404) {
      return null;
    }

    if (response.status === 405 || response.status === 501) {
      const headResp = await this.performFetch(url, {
        method: 'HEAD',
        headers: this.getAuthHeaders(),
      });
      if (headResp.status === 404) return null;
      if (!headResp.ok) {
        throw await this.buildHttpError(headResp, 'getFileMeta(HEAD)');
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
      throw await this.buildHttpError(response, 'getFileMeta');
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
      ...this.getAuthHeaders(),
      ...(rangeHeader ? { Range: rangeHeader } : {}),
    };
    const response = await this.performFetch(url, {
      method: 'GET',
      headers,
      signal: options?.signal,
    });
    if (response.status === 416) {
      throw new WebDavApiError('Range not satisfiable', 416, 'RANGE_NOT_SATISFIABLE');
    }
    if (!response.ok && response.status !== 206) {
      throw await this.buildHttpError(response, 'downloadFileRange');
    }
    const contentRange = parseContentRangeHeader(response.headers.get('Content-Range'));
    const lenHdr = response.headers.get('Content-Length');
    const contentLen = lenHdr ? Number(lenHdr) : NaN;
    const totalSize =
      contentRange.totalSize ??
      (response.status === 200 && Number.isFinite(contentLen) && contentLen >= 0
        ? contentLen
        : undefined);
    const eTag = response.headers.get('ETag')?.trim() || undefined;
    const lmHdr = response.headers.get('Last-Modified');
    const parsedLm = lmHdr ? Date.parse(lmHdr) : NaN;
    const lastModified = Number.isFinite(parsedLm) && parsedLm > 0 ? parsedLm : undefined;

    return {
      stream: readStreamFallbackFromResponse(response),
      status: response.status,
      contentRangeStart: contentRange.start,
      contentRangeEnd: contentRange.end,
      totalSize,
      eTag,
      lastModified,
    };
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
    const existing = await this.collectionExistsInParentListing(url);
    if (existing === true || existing === 'file') {
      throw new WebDavApiError(`Folder already exists: ${targetRel}`, 405, 'CONFLICT');
    }
    const response = await this.performFetch(url, {
      method: 'MKCOL',
      headers: this.getAuthHeaders(),
    });
    if (response.status === 405) {
      throw new WebDavApiError(`Folder already exists: ${targetRel}`, 405, 'CONFLICT');
    }
    if (!response.ok) {
      throw await this.buildHttpError(response, 'createFolder');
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
    const response = await this.performFetch(url, {
      method: 'PUT',
      headers: {
        ...this.getAuthHeaders(),
        'Content-Type': file.type || 'application/octet-stream',
      },
      body,
      signal,
    });
    if (!response.ok) {
      throw await this.buildHttpError(response, 'uploadFile');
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

    const response = await this.performFetch(srcUrl, {
      method: 'MOVE',
      headers: {
        ...this.getAuthHeaders(),
        Destination: destUrl,
        Overwrite: 'F',
      },
    });
    if (!response.ok) {
      throw await this.buildHttpError(response, 'renameEntry');
    }
  }

  async deleteEntry(entryPath: string, isFolder: boolean): Promise<void> {
    this.assertWritable();
    const normSrc = normalizeRelativePosixPath(entryPath);
    if (!normSrc) {
      throw new WebDavApiError('Delete path is required', 400, 'INVALID_PATH');
    }
    const url = this.buildBooksUrl(normSrc, isFolder);
    const response = await this.performFetch(url, {
      method: 'DELETE',
      headers: this.getAuthHeaders(),
    });
    if (!response.ok) {
      throw await this.buildHttpError(response, 'deleteEntry');
    }
  }

  // -------------------- SyncProvider --------------------

  private async ensureFolderCollection(syncSubfolderPath: string): Promise<void> {
    const normSub = normalizeRelativePosixPath(syncSubfolderPath);
    if (this.ensuredFolders.has(normSub)) return;

    const url = this.buildSyncUrl(normSub, true);
    // List the parent collection first: only MKCOL when this folder is absent
    // from the listing, so an existing sync tree produces no 405 responses.
    // Folders discovered in the listing are cached for sibling ensures.
    const entries = await this.listParentCollectionEntries(url);
    if (entries) {
      this.cacheDiscoveredSyncFolders(entries);
      if (this.ensuredFolders.has(normSub)) return;
    }

    const response = await this.performFetch(url, {
      method: 'MKCOL',
      headers: this.getAuthHeaders(),
    });

    // RFC 4918: 201 Created = created; 405 Method Not Allowed (or 301) = collection
    // already exists (kept as a race/indeterminate-listing fallback).
    if (response.ok || response.status === 405 || response.status === 301) {
      this.ensuredFolders.add(normSub);
      return;
    }

    throw await this.buildHttpError(response, `MKCOL ${normSub || this.syncFolder}`);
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
    const response = await this.performFetch(url, {
      method: 'GET',
      headers: this.getAuthHeaders(),
    });
    if (response.status === 404) {
      return null;
    }
    if (!response.ok) {
      throw await this.buildHttpError(response, `readLegacy(${baseRelativePath})`);
    }
    return new Uint8Array(await response.arrayBuffer());
  }

  async readCloudConfigFile(): Promise<Uint8Array | null> {
    const unified = await this.readSyncFile('cloud-config.json');
    if (unified) return unified;
    if (this.syncFolder !== '.folio-reader') {
      try {
        return await this.readBaseRootLegacyFile('.folio-reader/cloud-config.json');
      } catch {
        return null;
      }
    }
    return null;
  }

  async writeCloudConfigFile(data: Uint8Array): Promise<void> {
    await this.writeSyncFile('cloud-config.json', data, 'application/json');
  }

  private getSyncResponse(path: string): Promise<Response> {
    return this.performFetch(this.buildSyncUrl(path, false), {
      method: 'GET',
      headers: this.getAuthHeaders(),
    });
  }

  async readSyncFile(relativePath: string): Promise<Uint8Array | null> {
    const response = await this.getSyncResponse(relativePath);
    if (response.status === 404) {
      if (
        normalizeRelativePosixPath(relativePath) === 'metadata-catalog.json.gz' &&
        this.syncFolder !== '.folio-reader'
      ) {
        try {
          return await this.readBaseRootLegacyFile('.folio-reader/metadata-catalog.json.gz');
        } catch {
          return null;
        }
      }
      return null;
    }
    if (!response.ok) {
      throw await this.buildHttpError(response, 'readSyncFile');
    }
    return new Uint8Array(await response.arrayBuffer());
  }

  async readVersionedSyncFile(path: string) {
    const response = await this.getSyncResponse(path);
    if (response.status === 404) return { data: null, version: null };
    if (!response.ok) throw await this.buildHttpError(response, 'readVersionedSyncFile');
    const version = response.headers.get('ETag');
    if (!version || !STRONG_ETAG.test(version)) {
      throw new WebDavApiError(
        'Safe sync requires a strong ETag on GET; expose ETag in the WebDAV CORS configuration.',
        response.status
      );
    }
    return { data: new Uint8Array(await response.arrayBuffer()), version };
  }

  async getSyncFileMeta(relativePath: string): Promise<SyncFileMeta | null> {
    const url = this.buildSyncUrl(relativePath, false);
    const response = await this.performFetch(url, {
      method: 'HEAD',
      headers: this.getAuthHeaders(),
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

  async writeSyncFile(
    relativePath: string,
    data: Uint8Array,
    contentType = 'application/octet-stream'
  ): Promise<void> {
    await this.putSyncFile(relativePath, data, contentType);
  }

  async writeVersionedSyncFile(
    path: string,
    data: Uint8Array,
    expectedVersion: string | null,
    contentType = 'application/octet-stream'
  ): Promise<void> {
    if (expectedVersion !== null && !STRONG_ETAG.test(expectedVersion)) {
      throw new WebDavApiError('If-Match requires a single strong ETag', 0);
    }
    await this.putSyncFile(path, data, contentType, expectedVersion);
  }

  private async putSyncFile(
    relativePath: string,
    data: Uint8Array,
    contentType: string,
    expectedVersion?: string | null
  ): Promise<void> {
    await this.ensureSyncParentFolders(relativePath);
    const url = this.buildSyncUrl(relativePath, false);
    const headers = new Headers(this.getAuthHeaders());
    headers.set('Content-Type', contentType);
    if (expectedVersion === null) headers.set('If-None-Match', '*');
    else if (expectedVersion !== undefined) headers.set('If-Match', expectedVersion);
    const sendPut = () => {
      const bodyCopy = new Uint8Array(data.byteLength);
      bodyCopy.set(data);
      return this.performFetch(url, {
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
      throw await this.buildHttpError(response, 'writeSyncFile');
    }
  }

  async deleteSyncFile(relativePath: string): Promise<void> {
    const url = this.buildSyncUrl(relativePath, false);
    const response = await this.performFetch(url, {
      method: 'DELETE',
      headers: this.getAuthHeaders(),
    });
    if (response.status === 404) {
      return;
    }
    if (!response.ok) {
      throw await this.buildHttpError(response, 'deleteSyncFile');
    }
  }
}
