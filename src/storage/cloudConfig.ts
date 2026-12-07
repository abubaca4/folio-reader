import { type CatalogSourceIdentity, normalizeRelativePosixPath } from './providers';

export const CLOUD_CONFIG_SCHEMA_VERSION = 1 as const;
export const DROPBOX_CLOUD_CONFIG_PATH = '/.cloudreader/cloud-config.json';
export const DROPBOX_LEGACY_CLOUD_CONFIG_PATH = '/cloud-config.json';
export const WEBDAV_CLOUD_CONFIG_PATH = '.cloudreader/cloud-config.json';
export const WEBDAV_LEGACY_CLOUD_CONFIG_PATH = '.folio-reader/cloud-config.json';

function fnv1a32(input: string, seed: number): string {
  let hash = seed >>> 0;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

function normalizeAccountOrUrlForKey(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (!trimmed) return 'default';
  try {
    const u = new URL(trimmed);
    const portPart = u.port ? `:${u.port}` : '';
    const cleanPath = u.pathname.replace(/\/+$/, '');
    return `${u.protocol.toLowerCase()}//${u.hostname.toLowerCase()}${portPart}${cleanPath}`;
  } catch {
    return trimmed.toLowerCase();
  }
}

/**
 * Generates a short deterministic filename-safe key for a book source from
 * `(providerType, accountIdOrUrl, normalizedBooksSubfolder)` so separate sources or
 * subfolders never collide inside the unified sync directory.
 */
export function computeCatalogSourceKey(identity: CatalogSourceIdentity): string {
  const providerType = (identity.providerType || 'cloud').trim().toLowerCase() || 'cloud';
  const accountOrUrl = normalizeAccountOrUrlForKey(identity.accountIdOrUrl || '');
  const subfolder = normalizeRelativePosixPath(identity.booksSubfolder || '').toLowerCase();
  const canonical = `${providerType}\n${accountOrUrl}\n${subfolder}`;
  const readableSlug = `${providerType}-${subfolder || accountOrUrl}`
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 20)
    .replace(/-+$/, '');
  const hashHex = fnv1a32(canonical, 0x811c9dc5) + fnv1a32(canonical, 0x9e3779b9).slice(0, 4);
  return readableSlug ? `${readableSlug}-${hashHex}` : hashHex;
}

export function getMetadataCatalogSyncPath(sourceKey: string): string {
  return `catalogs/metadata-${sourceKey}.json.gz`;
}

export interface CloudMetadataCatalogSettings {
  enabled: boolean;
  lastIndexedAt?: number;
  indexedCount?: number;
}

export interface CloudConfigFile {
  schemaVersion: 1;
  booksSubfolder: string;
  metadataCatalog: CloudMetadataCatalogSettings;
  updatedAt: number;
}

export function parseCloudConfigJson(raw: Uint8Array | null): CloudConfigFile | null {
  if (!raw || raw.byteLength === 0) return null;
  try {
    const parsed = JSON.parse(new TextDecoder().decode(raw)) as Partial<CloudConfigFile>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    if (parsed.schemaVersion !== undefined && parsed.schemaVersion !== 1) return null;
    const rawSubfolder = typeof parsed.booksSubfolder === 'string' ? parsed.booksSubfolder : '';
    const rawCatalog = parsed.metadataCatalog;
    const enabled = Boolean(
      rawCatalog && typeof rawCatalog === 'object' && rawCatalog.enabled === true
    );
    const lastIndexedAt =
      rawCatalog &&
      typeof rawCatalog === 'object' &&
      typeof rawCatalog.lastIndexedAt === 'number' &&
      Number.isFinite(rawCatalog.lastIndexedAt)
        ? rawCatalog.lastIndexedAt
        : undefined;
    const indexedCount =
      rawCatalog &&
      typeof rawCatalog === 'object' &&
      typeof rawCatalog.indexedCount === 'number' &&
      Number.isFinite(rawCatalog.indexedCount)
        ? rawCatalog.indexedCount
        : undefined;

    return {
      schemaVersion: CLOUD_CONFIG_SCHEMA_VERSION,
      booksSubfolder: normalizeRelativePosixPath(rawSubfolder),
      metadataCatalog: {
        enabled,
        ...(lastIndexedAt !== undefined ? { lastIndexedAt } : {}),
        ...(indexedCount !== undefined ? { indexedCount } : {}),
      },
      updatedAt:
        typeof parsed.updatedAt === 'number' && Number.isFinite(parsed.updatedAt)
          ? parsed.updatedAt
          : 0,
    };
  } catch {
    return null;
  }
}

export function serializeCloudConfigJson(config: CloudConfigFile): Uint8Array {
  const payload: CloudConfigFile = {
    schemaVersion: CLOUD_CONFIG_SCHEMA_VERSION,
    booksSubfolder: normalizeRelativePosixPath(config.booksSubfolder),
    metadataCatalog: {
      enabled: Boolean(config.metadataCatalog.enabled),
      ...(config.metadataCatalog.lastIndexedAt !== undefined
        ? { lastIndexedAt: config.metadataCatalog.lastIndexedAt }
        : {}),
      ...(config.metadataCatalog.indexedCount !== undefined
        ? { indexedCount: config.metadataCatalog.indexedCount }
        : {}),
    },
    updatedAt: config.updatedAt,
  };
  return new TextEncoder().encode(JSON.stringify(payload, null, 2));
}
