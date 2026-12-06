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
  lastConnectedAt?: number;
}
