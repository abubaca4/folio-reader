import { DEFAULT_DROPBOX_APP_KEY } from '../dropbox/DropboxProvider';
import { isOneDriveClientId, type OneDriveConnectionConfig } from '../onedrive/config';
import { normalizeRelativePosixPath } from '../providers';
import type { WebDavAuthConfig, WebDavConnectionConfig } from '../webdav/types';
import type {
  CloudConnectionConfig,
  ConnectionRegistryState,
  DropboxConnectionConfig,
} from './types';

function sanitizeWebDavAuth(raw: unknown): WebDavAuthConfig {
  if (!raw || typeof raw !== 'object') return { type: 'none' };
  const obj = raw as Record<string, unknown>;
  if (obj.type === 'basic') {
    return {
      type: 'basic',
      username: typeof obj.username === 'string' ? obj.username : '',
      password: typeof obj.password === 'string' ? obj.password : '',
    };
  }
  if (obj.type === 'bearer') {
    return {
      type: 'bearer',
      token: typeof obj.token === 'string' ? obj.token : '',
    };
  }
  return { type: 'none' };
}

function trimString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function lastConnectedAt(value: unknown): number | undefined {
  return typeof value === 'number' ? value : undefined;
}

function sanitizeDropbox(item: DropboxConnectionConfig, sourceId: string): DropboxConnectionConfig {
  return {
    sourceId,
    providerType: 'dropbox',
    displayName: trimString(item.displayName) || 'Dropbox',
    appKey: typeof item.appKey === 'string' ? item.appKey.trim() : DEFAULT_DROPBOX_APP_KEY,
    booksSubfolder: typeof item.booksSubfolder === 'string' ? item.booksSubfolder : '',
    syncFolder: trimString(item.syncFolder) || '.cloudreader',
    accountLabel: trimString(item.accountLabel) || undefined,
    accountId: trimString(item.accountId) || undefined,
    enabled: item.enabled !== false,
    metadataCatalogEnabled: Boolean(item.metadataCatalogEnabled),
    lastConnectedAt: lastConnectedAt(item.lastConnectedAt),
  };
}

function sanitizeOneDrive(
  item: OneDriveConnectionConfig,
  sourceId: string
): OneDriveConnectionConfig | null {
  if (
    typeof item.clientId !== 'string' ||
    !isOneDriveClientId(item.clientId) ||
    typeof item.accountId !== 'string' ||
    !item.accountId
  )
    return null;
  const booksSubfolder =
    typeof item.booksSubfolder === 'string' ? normalizeRelativePosixPath(item.booksSubfolder) : '';
  return {
    sourceId,
    providerType: 'onedrive',
    displayName:
      trimString(item.displayName) ||
      (booksSubfolder ? `OneDrive (${booksSubfolder})` : 'OneDrive'),
    clientId: item.clientId.toLowerCase(),
    accountId: item.accountId,
    booksRoot: item.booksRoot === 'app' ? 'app' : 'drive',
    canWriteBooks: item.booksRoot !== 'app' && item.canWriteBooks === true,
    booksSubfolder,
    enabled: item.enabled !== false,
    metadataCatalogEnabled: Boolean(item.metadataCatalogEnabled),
  };
}

function sanitizeWebDav(
  item: WebDavConnectionConfig,
  sourceId: string
): WebDavConnectionConfig | null {
  const baseUrl = trimString(item.baseUrl).replace(/\/+$/, '');
  if (!baseUrl) return null;
  return {
    sourceId,
    providerType: 'webdav',
    displayName: trimString(item.displayName) || 'WebDAV',
    baseUrl,
    booksRootPath: typeof item.booksRootPath === 'string' ? item.booksRootPath : '',
    syncFolder: trimString(item.syncFolder) || '.cloudreader',
    auth: sanitizeWebDavAuth(item.auth),
    enabled: item.enabled !== false,
    ...(item.readOnly ? { readOnly: true } : {}),
    metadataCatalogEnabled: Boolean(item.metadataCatalogEnabled),
    lastConnectedAt: lastConnectedAt(item.lastConnectedAt),
  };
}

function sanitizeConnection(item: CloudConnectionConfig): CloudConnectionConfig | null {
  if (!item || typeof item !== 'object') return null;
  const sourceId = trimString(item.sourceId);
  if (!sourceId) return null;
  switch (item.providerType) {
    case 'dropbox':
      return sanitizeDropbox(item, sourceId);
    case 'onedrive':
      return sanitizeOneDrive(item, sourceId);
    case 'webdav':
      return sanitizeWebDav(item, sourceId);
    default:
      return null;
  }
}

export function sanitizeRegistryState(raw: unknown): ConnectionRegistryState {
  if (!raw || typeof raw !== 'object') return { connections: [], activeSyncSourceId: null };
  const obj = raw as Partial<ConnectionRegistryState>;
  const connections: CloudConnectionConfig[] = [];
  if (Array.isArray(obj.connections)) {
    for (const item of obj.connections) {
      const conn = sanitizeConnection(item);
      if (conn) connections.push(conn);
    }
  }
  const activeSyncSourceId =
    typeof obj.activeSyncSourceId === 'string' &&
    connections.some((c) => c.sourceId === obj.activeSyncSourceId)
      ? obj.activeSyncSourceId
      : null;
  return { connections, activeSyncSourceId };
}

type ConnectionMetadata = Pick<
  DropboxConnectionConfig,
  'metadataCatalogEnabled' | 'lastConnectedAt'
>;

function connectionMetadata(
  input: ConnectionMetadata,
  previous: ConnectionMetadata
): ConnectionMetadata {
  return {
    metadataCatalogEnabled:
      input.metadataCatalogEnabled ?? previous.metadataCatalogEnabled ?? false,
    lastConnectedAt: input.lastConnectedAt ?? previous.lastConnectedAt,
  };
}

function connectionName(
  input: string | undefined,
  previous: string | undefined,
  fallback: string
): string {
  return input?.trim() || previous || fallback;
}

export function createDropboxConfig(
  input: Partial<Omit<DropboxConnectionConfig, 'providerType'>>,
  sourceId: string,
  existing?: DropboxConnectionConfig
): DropboxConnectionConfig {
  const previous: Partial<DropboxConnectionConfig> = existing ?? {};
  return {
    sourceId,
    providerType: 'dropbox',
    displayName: connectionName(input.displayName, previous.displayName, 'Dropbox'),
    appKey: (input.appKey ?? previous.appKey ?? DEFAULT_DROPBOX_APP_KEY).trim(),
    booksSubfolder: input.booksSubfolder ?? previous.booksSubfolder ?? '',
    syncFolder: input.syncFolder?.trim() || previous.syncFolder || '.cloudreader',
    accountId: input.accountId?.trim() || previous.accountId,
    accountLabel: input.accountLabel?.trim() || previous.accountLabel,
    enabled: input.enabled ?? previous.enabled ?? true,
    ...connectionMetadata(input, previous),
  };
}

export function sameDropboxProvider(
  existing: DropboxConnectionConfig,
  next: DropboxConnectionConfig
): boolean {
  return (
    existing.displayName === next.displayName &&
    existing.appKey === next.appKey &&
    existing.booksSubfolder === next.booksSubfolder &&
    existing.syncFolder === next.syncFolder &&
    existing.accountLabel === next.accountLabel &&
    existing.enabled === next.enabled
  );
}

export function sameDropboxMetadata(
  existing: DropboxConnectionConfig,
  next: DropboxConnectionConfig
): boolean {
  return (
    existing.accountId === next.accountId &&
    Boolean(existing.metadataCatalogEnabled) === Boolean(next.metadataCatalogEnabled) &&
    existing.lastConnectedAt === next.lastConnectedAt
  );
}

export function createWebDavConfig(
  input: Partial<Omit<WebDavConnectionConfig, 'providerType'>>,
  sourceId: string,
  cleanedUrl: string,
  host: string,
  existing?: WebDavConnectionConfig
): WebDavConnectionConfig {
  const previous: Partial<WebDavConnectionConfig> = existing ?? {};
  return {
    sourceId,
    providerType: 'webdav',
    displayName: connectionName(input.displayName, previous.displayName, host || 'WebDAV'),
    baseUrl: cleanedUrl,
    booksRootPath: input.booksRootPath ?? previous.booksRootPath ?? '',
    syncFolder: input.syncFolder?.trim() || previous.syncFolder || '.cloudreader',
    auth: input.auth ?? previous.auth ?? { type: 'none' },
    enabled: input.enabled ?? previous.enabled ?? true,
    ...((input.readOnly ?? previous.readOnly) ? { readOnly: true } : {}),
    ...connectionMetadata(input, previous),
  };
}

export function sameWebDavProvider(
  existing: WebDavConnectionConfig,
  next: WebDavConnectionConfig
): boolean {
  return (
    existing.displayName === next.displayName &&
    existing.baseUrl === next.baseUrl &&
    existing.booksRootPath === next.booksRootPath &&
    existing.syncFolder === next.syncFolder &&
    existing.enabled === next.enabled &&
    Boolean(existing.readOnly) === Boolean(next.readOnly) &&
    JSON.stringify(existing.auth) === JSON.stringify(next.auth)
  );
}

export function sameWebDavMetadata(
  existing: WebDavConnectionConfig,
  next: WebDavConnectionConfig
): boolean {
  return (
    Boolean(existing.metadataCatalogEnabled) === Boolean(next.metadataCatalogEnabled) &&
    existing.lastConnectedAt === next.lastConnectedAt
  );
}
