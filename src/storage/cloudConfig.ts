import { normalizeRelativePosixPath } from './providers';

export const CLOUD_CONFIG_SCHEMA_VERSION = 1 as const;
export const DROPBOX_CLOUD_CONFIG_PATH = '/cloud-config.json';
export const WEBDAV_CLOUD_CONFIG_PATH = '.folio-reader/cloud-config.json';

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
