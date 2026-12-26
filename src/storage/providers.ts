import { bookExtensions } from '@/parsers/core/formats';
import { diagnosticSuffix } from '@/parsers/signatures/extensions';
export type KnownBookProviderType = 'local' | 'dropbox' | 'webdav' | 'onedrive';
export type KnownSyncProviderType = 'dropbox' | 'gdrive-appdata' | 'webdav' | 'onedrive';
export type ProviderType = KnownBookProviderType | KnownSyncProviderType | (string & {});

export interface CloudFileEntry {
  id: string;
  name: string;
  /** Normalized POSIX path from source root, e.g. "BOOKS/fanfics/SWvsWH40K.epub" */
  relativePath: string;
  isFolder: boolean;
  size: number;
  /** Unix timestamp (ms) */
  mtime: number;
  /** Provider version/change tag (rev / eTag / cTag) */
  eTag?: string;
  /** Optional provider-computed content hash (e.g. Dropbox 4 MiB block content_hash) */
  providerHash?: string;
}

export type CloudEntry = CloudFileEntry;

const SUPPORTED_CLOUD_BOOK_EXTENSIONS = [...bookExtensions, '.7z', '.rar'] as const;

export function isSupportedCloudBookFileName(name: string): boolean {
  const lower = name.trim().toLowerCase();
  return SUPPORTED_CLOUD_BOOK_EXTENSIONS.some((ext) => lower.endsWith(ext));
}

export function isBrowsableCloudBookFileName(name: string): boolean {
  return isSupportedCloudBookFileName(name) || diagnosticSuffix(name.trim()) !== undefined;
}

export function filterBrowsableCloudEntries(items: readonly CloudFileEntry[]): CloudFileEntry[] {
  return items.filter((item) => item.isFolder || isBrowsableCloudBookFileName(item.name));
}

export interface RangeDownloadOptions {
  startByte?: number;
  endByte?: number;
  signal?: AbortSignal;
}

export interface RangeDownloadResponse {
  stream: ReadableStream<Uint8Array>;
  status: number;
  contentRangeStart?: number;
  contentRangeEnd?: number;
  totalSize?: number;
  eTag?: string;
  rev?: string;
  lastModified?: number;
}

export function formatHttpRangeHeader(options?: RangeDownloadOptions): string | undefined {
  if (!options || options.startByte === undefined) return undefined;
  const start = Math.max(0, Math.floor(options.startByte));
  if (options.endByte !== undefined && Number.isFinite(options.endByte)) {
    const end = Math.max(start, Math.floor(options.endByte));
    return `bytes=${start}-${end}`;
  }
  return `bytes=${start}-`;
}

export function parseContentRangeHeader(rawHeader: string | null): {
  start?: number;
  end?: number;
  totalSize?: number;
} {
  if (!rawHeader) return {};
  const match = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec(rawHeader.trim());
  if (!match) return {};
  const start = Number(match[1]);
  const end = Number(match[2]);
  const totalSize = match[3] && match[3] !== '*' ? Number(match[3]) : undefined;
  return {
    start: Number.isFinite(start) ? start : undefined,
    end: Number.isFinite(end) ? end : undefined,
    totalSize: totalSize !== undefined && Number.isFinite(totalSize) ? totalSize : undefined,
  };
}

export interface CatalogSourceIdentity {
  providerType: ProviderType | string;
  /** Account label (Dropbox) or normalized server baseUrl (WebDAV). */
  accountIdOrUrl: string;
  /** Normalized books subfolder / root path (empty string for source root). */
  booksSubfolder: string;
}

export interface BookSourceProvider {
  readonly sourceId: string;
  readonly providerType: ProviderType;
  readonly displayName: string;
  readonly canWrite?: boolean;

  getAccountLabel?(): string | undefined;
  getCatalogSourceIdentity?(): CatalogSourceIdentity;
  isAuthenticated(): Promise<boolean>;
  authenticate(): Promise<void>;
  logout(): Promise<void>;

  listDirectory(relativePath: string): Promise<CloudFileEntry[]>;
  searchFiles?(query: string, basePath?: string): Promise<CloudFileEntry[]>;
  getFileMeta(relativePath: string): Promise<CloudFileEntry | null>;
  downloadFileStream(
    relativePath: string,
    signal?: AbortSignal
  ): Promise<ReadableStream<Uint8Array>>;
  downloadFileRange?(
    relativePath: string,
    options?: RangeDownloadOptions
  ): Promise<RangeDownloadResponse>;
  /** Optional per-cloud config file (`/.cloudreader/cloud-config.json` on Dropbox, `<syncFolder>/cloud-config.json` on WebDAV). */
  readCloudConfigFile?(): Promise<Uint8Array | null>;
  writeCloudConfigFile?(data: Uint8Array): Promise<void>;

  createFolder?(parentPath: string, folderName: string): Promise<void>;
  uploadFile?(
    parentPath: string,
    file: File,
    onProgress?: (loaded: number, total: number) => void,
    signal?: AbortSignal
  ): Promise<void>;
  renameEntry?(entryPath: string, newName: string, isFolder: boolean): Promise<void>;
  deleteEntry?(entryPath: string, isFolder: boolean): Promise<void>;
}

export interface SyncFileMeta {
  eTag?: string;
  mtime?: number;
  size?: number;
}

export interface SyncProvider {
  readonly sourceId?: string;
  readonly providerType: ProviderType;
  readonly displayName: string;

  isAuthenticated(): Promise<boolean>;
  authenticate(): Promise<void>;
  logout(): Promise<void>;

  readSyncFile(relativePath: string): Promise<Uint8Array | null>;
  /** Read bytes and their opaque version together; both are null only when absent. */
  readVersionedSyncFile?(
    path: string
  ): Promise<{ data: Uint8Array | null; version: string | null }>;
  /** Create only when absent (null), otherwise replace only the observed version. */
  writeVersionedSyncFile?(
    path: string,
    data: Uint8Array,
    expectedVersion: string | null,
    contentType?: string
  ): Promise<void>;
  /** Create only when absent. Reject a name conflict without replacing the existing file. */
  createSyncFile?(relativePath: string, data: Uint8Array, contentType?: string): Promise<void>;
  getSyncFileMeta?(relativePath: string): Promise<SyncFileMeta | null>;
  writeSyncFile(relativePath: string, data: Uint8Array, contentType?: string): Promise<void>;
  deleteSyncFile(relativePath: string): Promise<void>;
}

export interface ParsedSourceUri {
  sourceUri: string;
  accountLabel?: string;
  providerType: string;
  relativePath: string;
}

/**
 * Normalize a relative POSIX path (strips leading slashes, collapses duplicates, resolves `.` / `..` safely,
 * while preserving optional `::innerPath` multi-book archive suffixes).
 */
export function normalizeRelativePosixPath(rawPath: string): string {
  const archiveSep = rawPath.indexOf('::');
  const outer = archiveSep >= 0 ? rawPath.slice(0, archiveSep) : rawPath;
  const inner = archiveSep >= 0 ? rawPath.slice(archiveSep + 2) : null;

  const normalizeSegmentPart = (part: string): string => {
    const posix = part.replace(/\\/g, '/').trim();
    const out: string[] = [];
    for (const seg of posix.split('/')) {
      if (!seg || seg === '.') continue;
      if (seg === '..') {
        if (out.length > 0) out.pop();
        continue;
      }
      out.push(seg);
    }
    return out.join('/');
  };

  const normOuter = normalizeSegmentPart(outer);
  if (inner === null) return normOuter;
  const normInner = normalizeSegmentPart(inner);
  return normInner ? `${normOuter}::${normInner}` : normOuter;
}

/**
 * Validates a single cloud file or folder name against empty values, path separators,
 * and `.` / `..` traversal segments. Returns normalized trimmed name or `null` if invalid.
 */
export function validateCloudEntryName(rawName: string): string | null {
  const trimmed = rawName.trim();
  if (
    !trimmed ||
    trimmed === '.' ||
    trimmed.includes('/') ||
    trimmed.includes('\\') ||
    trimmed.includes('..')
  ) {
    return null;
  }
  return trimmed;
}

/**
 * Joins a normalized parent relative path with a validated child entry name.
 */
export function joinRelativePosixPath(parentPath: string, childName: string): string {
  const normParent = normalizeRelativePosixPath(parentPath);
  const cleanChild = childName.replace(/^\/+|\/+$/g, '').trim();
  if (!normParent) return cleanChild;
  if (!cleanChild) return normParent;
  return `${normParent}/${cleanChild}`;
}

// Older Dropbox clients wrote the colon in dbid: literally.
const SOURCE_URI_RE = /^(?:((?:dbid:)?[^/@:\s]+)@)?([a-z0-9][a-z0-9._-]*):\/(.*)$/i;

function usesProviderAccountId(provider: string): boolean {
  return provider === 'dropbox' || provider === 'onedrive';
}

/**
 * Format a canonical sourceUri:
 * - With account/label: `<accountOrLabel>@<providerType>:/<relativePath>` (e.g. `user@dropbox:/books/Dune.epub`)
 * - Without account/label (e.g. local files): `<providerType>:/<relativePath>` (e.g. `local:/Dune.fb2`)
 */
export function formatSourceUri(params: {
  providerType: string;
  relativePath: string;
  accountLabel?: string;
}): string {
  const provider = params.providerType.trim().toLowerCase();
  if (!provider) {
    throw new Error('providerType is required to format sourceUri');
  }
  const normalizedPath = normalizeRelativePosixPath(params.relativePath);
  const label = params.accountLabel?.trim();
  const encoded = label && usesProviderAccountId(provider) ? encodeURIComponent(label) : label;
  const authority = encoded ? `${encoded}@${provider}` : provider;
  return `${authority}:/${normalizedPath}`;
}

/**
 * Parse a canonical `sourceUri` into its components, or return null if input is not a `sourceUri`.
 */
export function parseSourceUri(uri: string): ParsedSourceUri | null {
  const trimmed = uri.trim();
  const match = SOURCE_URI_RE.exec(trimmed);
  if (!match) return null;
  let accountLabel = match[1]?.trim() || undefined;
  const providerType = match[2]!.toLowerCase();
  if (accountLabel && usesProviderAccountId(providerType)) {
    try {
      accountLabel = decodeURIComponent(accountLabel);
    } catch {
      return null;
    }
  }
  const relativePath = normalizeRelativePosixPath(match[3] ?? '');
  return {
    sourceUri: formatSourceUri({ providerType, relativePath, accountLabel }),
    accountLabel,
    providerType,
    relativePath,
  };
}

// Keep the existing <label>@webdav grammar readable by earlier clients.
export function webDavAccountLabel(baseUrl: string, username = ''): string | undefined {
  const escapePart = (part: string) => encodeURIComponent(part).replace(/~/g, '%7E');
  try {
    const host = new URL(baseUrl).host;
    return host ? `${escapePart(username.trim())}~${escapePart(host)}` : undefined;
  } catch {
    return undefined;
  }
}

function splitWebDavLabel(label: string) {
  const parts = label.split('~');
  if (parts.length !== 2 || !parts[1]) return null;
  try {
    return { user: decodeURIComponent(parts[0]!), host: decodeURIComponent(parts[1]) };
  } catch {
    return null;
  }
}

export function displaySourcePath(path: string): string {
  const uri = parseSourceUri(path);
  if (uri?.accountLabel && usesProviderAccountId(uri.providerType)) {
    const dropbox = uri.providerType === 'dropbox';
    const id = dropbox ? uri.accountLabel.replace(/^dbid:/, '') : uri.accountLabel;
    return `${dropbox ? 'Dropbox' : 'OneDrive'} · ${id} · /${uri.relativePath}`;
  }
  if (uri?.providerType !== 'webdav' || !uri.accountLabel) return path;
  const account = splitWebDavLabel(uri.accountLabel);
  if (!account) return path;
  const authority = account.user ? `${account.user}@${account.host}` : account.host;
  return `WebDAV · ${authority} · /${uri.relativePath}`;
}

export function matchesCloudAccount(
  provider: BookSourceProvider,
  savedUri: string | undefined
): boolean {
  return matchesParsedAccount(provider, savedUri ? parseSourceUri(savedUri) : null);
}

export function cloudThumbnailSourceId(
  sourceId: string,
  providerType?: string,
  accountLabel?: string
): string {
  if (!providerType || !usesProviderAccountId(providerType) || !accountLabel) return sourceId;
  // Older thumbnail storage lowercases lookup keys. Escape uppercase letters to keep IDs distinct.
  const label = encodeURIComponent(accountLabel).replace(/%[\da-fA-F]{2}|[A-Z]/g, (token) =>
    token.startsWith('%') ? token.toLowerCase() : `%${token.charCodeAt(0).toString(16)}`
  );
  return `${providerType}@${label}`;
}

function matchesParsedAccount(
  provider: BookSourceProvider,
  saved: ParsedSourceUri | null
): boolean {
  if (!saved?.accountLabel || saved.providerType !== provider.providerType) return false;
  const current = provider.getAccountLabel?.();
  if (!current) return false;
  if (current === saved.accountLabel) return true;
  if (provider.providerType !== 'webdav') return false;
  // Old history stores only the username (or the hostname for anonymous access).
  if (saved.accountLabel.includes('~')) return false;
  const account = splitWebDavLabel(current);
  if (!account) return false;
  const legacy = account.user || new URL(`https://${account.host}`).hostname;
  return legacy.replace(/[/@:\s]+/g, '_') === saved.accountLabel;
}

// Connection IDs survive credential edits and usernames can repeat on different servers.
export function resolveCloudHistorySource(
  providers: BookSourceProvider[],
  sourceId: string | undefined,
  uri: ParsedSourceUri | null
): BookSourceProvider | undefined {
  if (!uri?.accountLabel || uri.providerType === 'local') return undefined;
  const matches = providers.filter((provider) => matchesParsedAccount(provider, uri));
  if (matches.length !== 1) return undefined;
  if (uri.providerType === 'webdav' && !uri.accountLabel.includes('~')) {
    const current = providers.find((provider) => provider.sourceId === sourceId);
    if (current && current !== matches[0]) return undefined;
  }
  return matches[0];
}

const LOCAL_CLOUD_CACHE_PREFIX_RE = /^cloud\/[^/]+\//i;

/**
 * Strip any legacy internal local-cache prefix (`cloud/<sourceId>/`) from a remote
 * path while preserving original character casing.
 */
export function stripLocalCloudCachePrefix(rawPath: string): string {
  const normalized = normalizeRelativePosixPath(rawPath);
  return normalized.replace(LOCAL_CLOUD_CACHE_PREFIX_RE, '');
}

/**
 * Strip any `<accountOrLabel>@<providerType>:/` (or `<providerType>:/`) prefix so
 * cross-source path-suffix matching compares only normalized relative POSIX paths.
 */
export function stripSourceUriPrefix(uriOrPath: string): string {
  const parsed = parseSourceUri(uriOrPath);
  if (parsed) return stripLocalCloudCachePrefix(parsed.relativePath);
  return stripLocalCloudCachePrefix(uriOrPath);
}
