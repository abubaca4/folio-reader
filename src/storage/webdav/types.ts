export type WebDavAuthConfig =
  | { type: 'none' }
  | { type: 'basic'; username: string; password: string }
  | { type: 'bearer'; token: string };

export interface WebDavProviderOptions {
  /** Unique source identifier (default: `'webdav:default'`) */
  sourceId?: string;
  /** Human-readable display label shown in Library/Drawer/Connections */
  displayName?: string;
  /** Base WebDAV URL (HTTPS or `http://localhost` for local testing) */
  baseUrl: string;
  /** Optional subfolder inside `baseUrl` for browsing books (e.g. `""` or `"books"`) */
  booksRootPath?: string;
  /** Folder under `baseUrl` root for sync files (default: `'.cloudreader'`) */
  syncFolder?: string;
  /** Authentication credentials (stored locally, never logged) */
  auth?: WebDavAuthConfig;
  /** Disables cloud write actions (`upload`, `createFolder`, `rename`, `delete`) when true */
  readOnly?: boolean;
  /** Optional fetch implementation override (for testing) */
  fetchFn?: typeof fetch;
}

export interface WebDavConnectionConfig {
  sourceId: string;
  providerType: 'webdav';
  displayName: string;
  baseUrl: string;
  booksRootPath: string;
  syncFolder: string;
  auth: WebDavAuthConfig;
  enabled: boolean;
  readOnly?: boolean;
  metadataCatalogEnabled?: boolean;
  lastConnectedAt?: number;
}

/**
 * Browsers block `http://` WebDAV requests from an `https://` origin (mixed content),
 * except for loopback hosts (`localhost`, `127.0.0.1`, `[::1]`).
 */
export function isBlockedMixedContentWebDavUrl(
  webDavUrl: string,
  pageProtocol?: string
): boolean {
  const effectiveProtocol =
    pageProtocol ?? (typeof window !== 'undefined' ? window.location.protocol : undefined);
  if (effectiveProtocol !== 'https:') return false;
  try {
    const parsed = new URL(webDavUrl.trim());
    if (parsed.protocol !== 'http:') return false;
    const host = parsed.hostname.toLowerCase();
    return host !== 'localhost' && host !== '127.0.0.1' && host !== '[::1]';
  } catch {
    return false;
  }
}
