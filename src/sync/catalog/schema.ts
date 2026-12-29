export const METADATA_CATALOG_SCHEMA_VERSION = 1 as const;

export interface MetadataCatalogEntry {
  path: string;
  size: number;
  lastModified: number;
  etagOrRev?: string;
  format: string;
  title: string;
  authors: string[];
  series?: string;
  seriesIndex?: number;
  language?: string;
  indexedAt: number;
}

export interface MetadataCatalogFile {
  schemaVersion: 1;
  updatedAt: number;
  remoteEtag?: string;
  sourceKey?: string;
  entries: MetadataCatalogEntry[];
}
