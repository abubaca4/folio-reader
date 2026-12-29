import type { CloudFileEntry } from '@/storage/providers';
import type { MetadataCatalogEntry } from '@/sync/metadataCatalog';

export type CloudSortField = 'name' | 'mtime' | 'size';
export type CloudSortDirection = 'asc' | 'desc';
export type CloudSearchMode = 'filename' | 'metadata';

interface PreparedFileEntry {
  entry: CloudFileEntry;
  normPathLower: string;
  lowerName: string;
}

interface PreparedCatalogEntry {
  entry: CloudFileEntry;
  catalog: MetadataCatalogEntry;
  normPathLower: string;
  lowerTitle: string;
  lowerAuthors: string;
  lowerSeries: string;
}

export interface CloudSearchDataset {
  files: PreparedFileEntry[];
  catalogItems: PreparedCatalogEntry[];
}

interface CloudSearchWorkerSetDatasetMessage {
  type: 'setDataset';
  fileEntries: CloudFileEntry[];
  catalogEntries: MetadataCatalogEntry[];
}

interface CloudSearchWorkerSearchMessage {
  type: 'search';
  requestId: number;
  query: string;
  mode: CloudSearchMode;
  currentPath: string;
  sortField: CloudSortField;
  sortDir: CloudSortDirection;
  foldersFirst: boolean;
  remoteEntries?: CloudFileEntry[];
}

export type CloudSearchWorkerInboundMessage =
  | CloudSearchWorkerSetDatasetMessage
  | CloudSearchWorkerSearchMessage;

export interface CloudSearchWorkerOutboundMessage {
  type: 'searchResult';
  requestId: number;
  entries: CloudFileEntry[];
}

const WORKER_LATIN_FIRST_COLLATOR = new Intl.Collator('en', {
  numeric: true,
  sensitivity: 'base',
});

function normalizePosixLower(rawPath: string): string {
  return rawPath
    .replace(/\\/g, '/')
    .replace(/^\/+|\/+$/g, '')
    .replace(/\/{2,}/g, '/')
    .toLowerCase();
}

function normalizePosixDisplay(rawPath: string): string {
  return rawPath
    .replace(/\\/g, '/')
    .replace(/^\/+|\/+$/g, '')
    .replace(/\/{2,}/g, '/');
}

function isWithinPrefixLower(normPathLower: string, prefixLower: string): boolean {
  if (!prefixLower) return true;
  return normPathLower === prefixLower || normPathLower.startsWith(`${prefixLower}/`);
}

function getAsciiLatinRank(text: string): number {
  const trimmed = text.trim();
  if (!trimmed) return 3;
  const code = trimmed.charCodeAt(0);
  if ((code >= 65 && code <= 90) || (code >= 97 && code <= 122)) return 0;
  if (code >= 48 && code <= 57) return 1;
  return 2;
}

function compareCloudEntriesNatural(
  a: CloudFileEntry,
  b: CloudFileEntry,
  field: CloudSortField,
  dir: CloudSortDirection,
  foldersFirst: boolean
): number {
  if (foldersFirst && a.isFolder !== b.isFolder) {
    return a.isFolder ? -1 : 1;
  }
  let cmp = 0;
  if (field === 'mtime') {
    cmp = a.mtime - b.mtime;
  } else if (field === 'size') {
    cmp = (a.isFolder ? 0 : a.size) - (b.isFolder ? 0 : b.size);
  }
  if (cmp === 0) {
    const rA = getAsciiLatinRank(a.name);
    const rB = getAsciiLatinRank(b.name);
    if (rA !== rB) {
      cmp = rA - rB;
    } else {
      cmp = WORKER_LATIN_FIRST_COLLATOR.compare(a.name, b.name);
    }
  }
  return dir === 'asc' ? cmp : -cmp;
}

export function createCloudSearchDataset(
  fileEntries: readonly CloudFileEntry[],
  catalogEntries: readonly MetadataCatalogEntry[]
): CloudSearchDataset {
  const seenFiles = new Set<string>();
  const files: PreparedFileEntry[] = [];
  for (const item of fileEntries) {
    const normLower = normalizePosixLower(item.relativePath);
    if (!normLower || seenFiles.has(normLower)) continue;
    seenFiles.add(normLower);
    files.push({
      entry: item,
      normPathLower: normLower,
      lowerName: item.name.toLowerCase(),
    });
  }

  const seenCatalog = new Set<string>();
  const catalogItems: PreparedCatalogEntry[] = [];
  for (const cat of catalogEntries) {
    const normPath = normalizePosixDisplay(cat.path);
    const normLower = normPath.toLowerCase();
    if (!normLower || seenCatalog.has(normLower)) continue;
    seenCatalog.add(normLower);
    const baseName = normPath.split('/').pop() || normPath;
    catalogItems.push({
      entry: {
        id: normPath,
        name: baseName,
        relativePath: normPath,
        isFolder: false,
        size: cat.size,
        mtime: cat.lastModified,
        ...(cat.etagOrRev ? { eTag: cat.etagOrRev } : {}),
      },
      catalog: cat,
      normPathLower: normLower,
      lowerTitle: (cat.title || '').toLowerCase(),
      lowerAuthors: Array.isArray(cat.authors) ? cat.authors.join(' ').toLowerCase() : '',
      lowerSeries: (cat.series || '').toLowerCase(),
    });
  }

  return { files, catalogItems };
}

function findFilenameMatches(
  files: readonly PreparedFileEntry[],
  remoteEntries: readonly CloudFileEntry[],
  prefixLower: string,
  query: string
): CloudFileEntry[] {
  const results: CloudFileEntry[] = [];
  const seen = new Set<string>();
  for (const remote of remoteEntries) {
    const normLower = normalizePosixLower(remote.relativePath);
    if (!normLower || seen.has(normLower)) continue;
    // The remote entry owns this path even when its filename does not match.
    seen.add(normLower);
    if (!isWithinPrefixLower(normLower, prefixLower)) continue;
    if (remote.name.toLowerCase().includes(query)) {
      results.push(remote);
    }
  }
  for (const item of files) {
    if (seen.has(item.normPathLower)) continue;
    seen.add(item.normPathLower);
    if (!isWithinPrefixLower(item.normPathLower, prefixLower)) continue;
    if (item.lowerName.includes(query)) {
      results.push(item.entry);
    }
  }
  return results;
}

function findMetadataMatches(
  catalogItems: readonly PreparedCatalogEntry[],
  prefixLower: string,
  query: string
): CloudFileEntry[] {
  const results: CloudFileEntry[] = [];
  for (const item of catalogItems) {
    if (!isWithinPrefixLower(item.normPathLower, prefixLower)) continue;
    if (
      item.lowerTitle.includes(query) ||
      item.lowerAuthors.includes(query) ||
      item.lowerSeries.includes(query)
    ) {
      results.push(item.entry);
    }
  }
  return results;
}

export function executeCloudSearch(
  dataset: CloudSearchDataset,
  params: {
    query: string;
    mode: CloudSearchMode;
    currentPath: string;
    sortField: CloudSortField;
    sortDir: CloudSortDirection;
    foldersFirst: boolean;
    remoteEntries?: readonly CloudFileEntry[];
  }
): CloudFileEntry[] {
  const query = params.query.trim().toLowerCase();
  if (!query) return [];
  const prefixLower = normalizePosixLower(params.currentPath);
  const results =
    params.mode === 'metadata'
      ? findMetadataMatches(dataset.catalogItems, prefixLower, query)
      : findFilenameMatches(dataset.files, params.remoteEntries ?? [], prefixLower, query);

  results.sort((a, b) =>
    compareCloudEntriesNatural(a, b, params.sortField, params.sortDir, params.foldersFirst)
  );
  return results;
}
