import type { CloudFileEntry } from '@/storage/providers';
import { buildHttpError, WebDavApiError } from './apiErrors';
import { decodePathname, normalizeDecodedCollectionPath } from './metadata';
import { parsePropfindXmlResponses } from './propfind';
import { isBlockedMixedContentWebDavUrl, type WebDavAuthConfig } from './types';

const PROPFIND_BODY = `<?xml version="1.0" encoding="utf-8" ?>
<d:propfind xmlns:d="DAV:">
  <d:prop>
    <d:resourcetype/>
    <d:getcontentlength/>
    <d:getlastmodified/>
    <d:getetag/>
  </d:prop>
</d:propfind>`;

function encodeUtf8Base64(value: string): string {
  const bytes = new TextEncoder().encode(value);
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary);
}

export class WebDavClient {
  constructor(
    private readonly normalizedBaseUrl: string,
    private readonly auth: WebDavAuthConfig,
    private readonly fetchFn: typeof fetch
  ) {}

  getAuthHeaders(): Record<string, string> {
    if (this.auth.type === 'basic') {
      const encoded = encodeUtf8Base64(`${this.auth.username}:${this.auth.password}`);
      return { Authorization: `Basic ${encoded}` };
    }
    if (this.auth.type === 'bearer' && this.auth.token.trim()) {
      return { Authorization: `Bearer ${this.auth.token.trim()}` };
    }
    return {};
  }

  async performFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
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

  /**
   * Lists the parent collection (`PROPFIND Depth: 1`) of `collectionUrl`.
   * Returns `null` when the listing is indeterminate (non-207 response, network
   * failure, or unparsable body) so callers can fall back to the legacy MKCOL
   * attempt, which tolerates an already-existing collection via 405.
   */
  async listParentCollectionEntries(collectionUrl: string): Promise<CloudFileEntry[] | null> {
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
  async collectionExistsInParentListing(collectionUrl: string): Promise<boolean | 'file' | null> {
    const entries = await this.listParentCollectionEntries(collectionUrl);
    if (!entries) return null;
    const target = normalizeDecodedCollectionPath(decodePathname(new URL(collectionUrl).pathname));
    const entry = entries.find(
      (candidate) => normalizeDecodedCollectionPath(candidate.id) === target
    );
    if (!entry) return false;
    return entry.isFolder ? true : 'file';
  }

  collectionPropfindInit(depth: '0' | '1'): RequestInit {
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

  async probeCollection(url: string, kind: 'base' | 'subfolder' = 'subfolder'): Promise<boolean> {
    const response = await this.performFetch(url, this.collectionPropfindInit('0'));
    if (response.status === 404 && kind === 'subfolder') return false;
    if (!response.ok) throw await buildHttpError(response, `testConnection(${kind})`);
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

  async booksCollectionExists(url: string): Promise<boolean> {
    const listed = await this.collectionExistsInParentListing(url);
    if (listed === 'file') {
      throw new WebDavApiError('The WebDAV books path refers to a file', 409, 'INVALID_PATH');
    }
    return listed ?? this.probeCollection(url);
  }
}
