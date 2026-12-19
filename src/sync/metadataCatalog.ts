import { getPlatform } from '@/platform';
import {
  computeCatalogSourceKey,
  getMetadataCatalogSyncPath,
  parseCloudConfigJson,
} from '@/storage/cloudConfig';
import { getFolioDB } from '@/storage/db';
import { CloudStorageError } from '@/storage/errors';
import {
  type BookSourceProvider,
  type CatalogSourceIdentity,
  type CloudFileEntry,
  isSupportedCloudBookFileName,
  joinRelativePosixPath,
  normalizeRelativePosixPath,
  type SyncProvider,
} from '@/storage/providers';

export const METADATA_CATALOG_PATH = 'metadata-catalog.json.gz';
export const METADATA_CATALOG_SCHEMA_VERSION = 1 as const;
const LOCAL_CATALOG_CACHE_PREFIX = '__metadata_catalog_v1_';
const TREE_SCAN_CONCURRENCY = 5;

export function resolveMetadataCatalogSourceIdentity(
  sourceProvider: BookSourceProvider
): CatalogSourceIdentity {
  if (typeof sourceProvider.getCatalogSourceIdentity === 'function') {
    return sourceProvider.getCatalogSourceIdentity();
  }
  return {
    providerType: sourceProvider.providerType,
    accountIdOrUrl: sourceProvider.getAccountLabel?.() || sourceProvider.sourceId,
    booksSubfolder: '',
  };
}

export function getMetadataCatalogPathForSource(
  sourceProvider?: BookSourceProvider | string
): string {
  if (!sourceProvider) return METADATA_CATALOG_PATH;
  const sourceKey =
    typeof sourceProvider === 'string'
      ? sourceProvider
      : computeCatalogSourceKey(resolveMetadataCatalogSourceIdentity(sourceProvider));
  return getMetadataCatalogSyncPath(sourceKey);
}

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

export interface MetadataCatalogDiffPlan {
  unchangedEntries: MetadataCatalogEntry[];
  toScanFiles: CloudFileEntry[];
  prunedCount: number;
  totalScanBytes: number;
}

export interface MetadataCatalogScanProgress {
  done: number;
  total: number;
  currentFileName?: string;
}

export type CatalogPersistenceTarget = 'source' | 'sync-provider' | 'local-only';

export function isReadOnlyPermissionError(err: unknown): boolean {
  if (err instanceof CloudStorageError) {
    return err.code === 'MISSING_PERMISSIONS' || err.status === 403 || err.status === 405;
  }
  if (err && typeof err === 'object' && 'status' in err) {
    const st = (err as { status?: number }).status;
    return st === 403 || st === 405;
  }
  return false;
}

export interface MetadataCatalogScanResult {
  catalog: MetadataCatalogFile;
  scannedCount: number;
  unchangedCount: number;
  prunedCount: number;
  cancelled: boolean;
  persistedTo: CatalogPersistenceTarget;
}

const catalogListeners = new Set<(sourceId: string) => void>();

export function subscribeMetadataCatalogUpdated(listener: (sourceId: string) => void): () => void {
  catalogListeners.add(listener);
  return () => {
    catalogListeners.delete(listener);
  };
}

export function notifyMetadataCatalogUpdated(sourceId: string): void {
  for (const listener of catalogListeners) {
    listener(sourceId);
  }
}

function makeLocalCatalogKey(sourceId: string): string {
  return `${LOCAL_CATALOG_CACHE_PREFIX}${sourceId.trim()}`;
}

export async function getLocalMetadataCatalog(
  sourceId: string
): Promise<MetadataCatalogFile | null> {
  if (!sourceId.trim()) return null;
  try {
    const db = await getFolioDB();
    const row = await db.get('syncCache', makeLocalCatalogKey(sourceId));
    const val = row?.value as Partial<MetadataCatalogFile> | undefined;
    if (!val || !Array.isArray(val.entries)) return null;
    return {
      schemaVersion: METADATA_CATALOG_SCHEMA_VERSION,
      updatedAt: typeof val.updatedAt === 'number' ? val.updatedAt : 0,
      ...(typeof val.remoteEtag === 'string' && val.remoteEtag
        ? { remoteEtag: val.remoteEtag }
        : {}),
      ...(typeof val.sourceKey === 'string' && val.sourceKey ? { sourceKey: val.sourceKey } : {}),
      entries: val.entries,
    };
  } catch {
    return null;
  }
}

export async function saveLocalMetadataCatalog(
  sourceId: string,
  catalog: MetadataCatalogFile
): Promise<void> {
  if (!sourceId.trim()) return;
  const db = await getFolioDB();
  await db.put('syncCache', {
    key: makeLocalCatalogKey(sourceId),
    value: catalog,
    updatedAt: catalog.updatedAt || Date.now(),
  });
}

export async function deleteLocalMetadataCatalog(sourceId: string): Promise<void> {
  if (!sourceId.trim()) return;
  const db = await getFolioDB();
  await db.delete('syncCache', makeLocalCatalogKey(sourceId));
}

/**
 * Updates or prunes local IndexedDB metadata catalog entries when a cloud file/folder is
 * renamed (`newName` provided) or deleted (`newName` omitted).
 */
export async function updateLocalMetadataCatalogOnDeleteOrRename(params: {
  sourceId: string;
  entryPath: string;
  isFolder: boolean;
  newName?: string;
}): Promise<void> {
  const { sourceId, entryPath, isFolder, newName } = params;
  const existing = await getLocalMetadataCatalog(sourceId);
  if (!existing) return;

  const normOld = normalizeRelativePosixPath(entryPath);
  if (!normOld) return;
  const oldLower = normOld.toLowerCase();
  const oldPrefixLower = `${oldLower}/`;

  let normNew = '';
  if (newName) {
    const lastSlash = normOld.lastIndexOf('/');
    const parent = lastSlash > 0 ? normOld.slice(0, lastSlash) : '';
    normNew = joinRelativePosixPath(parent, newName);
  }

  let changed = false;
  const nextEntries: MetadataCatalogEntry[] = [];
  for (const item of existing.entries) {
    const normItem = normalizeRelativePosixPath(item.path);
    const itemLower = normItem.toLowerCase();
    const isDirect = !isFolder && itemLower === oldLower;
    const isInsideFolder =
      isFolder && (itemLower === oldLower || itemLower.startsWith(oldPrefixLower));

    if (!isDirect && !isInsideFolder) {
      nextEntries.push(item);
      continue;
    }

    changed = true;
    if (!normNew) {
      // Delete: drop matching item or folder descendants
      continue;
    }

    if (isDirect) {
      nextEntries.push({ ...item, path: normNew });
    } else {
      const rest = normItem.slice(normOld.length);
      nextEntries.push({ ...item, path: `${normNew}${rest}` });
    }
  }

  if (!changed) return;
  await saveLocalMetadataCatalog(sourceId, {
    ...existing,
    entries: nextEntries,
    updatedAt: Date.now(),
  });
  notifyMetadataCatalogUpdated(sourceId);
}

function isCatalogEntryUnchanged(existing: MetadataCatalogEntry, remote: CloudFileEntry): boolean {
  if (existing.size !== remote.size) return false;
  if (existing.etagOrRev && remote.eTag) {
    return existing.etagOrRev === remote.eTag;
  }
  return existing.lastModified === remote.mtime;
}

/**
 * Computes an incremental diff between the current remote file list and an existing catalog:
 * keeps unchanged files without re-downloading headers, queues only new/modified books,
 * and prunes deleted files.
 */
export function planMetadataCatalogScan(
  remoteBookFiles: readonly CloudFileEntry[],
  existingEntries: readonly MetadataCatalogEntry[]
): MetadataCatalogDiffPlan {
  const existingByPath = new Map<string, MetadataCatalogEntry>();
  for (const item of existingEntries) {
    existingByPath.set(normalizeRelativePosixPath(item.path).toLowerCase(), item);
  }

  const unchangedEntries: MetadataCatalogEntry[] = [];
  const toScanFiles: CloudFileEntry[] = [];
  const seenPaths = new Set<string>();
  let totalScanBytes = 0;

  for (const file of remoteBookFiles) {
    if (file.isFolder || !isSupportedCloudBookFileName(file.name)) continue;
    const normPath = normalizeRelativePosixPath(file.relativePath);
    const key = normPath.toLowerCase();
    if (seenPaths.has(key)) continue;
    seenPaths.add(key);

    const prev = existingByPath.get(key);
    if (prev && isCatalogEntryUnchanged(prev, file)) {
      unchangedEntries.push(prev);
    } else {
      toScanFiles.push({ ...file, relativePath: normPath });
      totalScanBytes += Math.max(0, file.size || 0);
    }
  }

  let prunedCount = 0;
  for (const key of existingByPath.keys()) {
    if (!seenPaths.has(key)) {
      prunedCount += 1;
    }
  }

  return {
    unchangedEntries,
    toScanFiles,
    prunedCount,
    totalScanBytes,
  };
}

export async function readRemoteMetadataCatalog(
  syncProvider: SyncProvider,
  sourceProviderOrKey?: BookSourceProvider | string
): Promise<MetadataCatalogFile | null> {
  const scopedPath = getMetadataCatalogPathForSource(sourceProviderOrKey);
  let raw = await syncProvider.readSyncFile(scopedPath);
  let matchedPath = scopedPath;

  // Graceful fallback to legacy non-scoped path (migration happens on next write)
  if ((!raw || raw.byteLength === 0) && scopedPath !== METADATA_CATALOG_PATH) {
    raw = await syncProvider.readSyncFile(METADATA_CATALOG_PATH);
    matchedPath = METADATA_CATALOG_PATH;
  }
  if (!raw || raw.byteLength === 0) return null;

  const decompressed = await getPlatform().compute.gzipDecompress(raw);
  const parsed = JSON.parse(new TextDecoder().decode(decompressed)) as Partial<MetadataCatalogFile>;
  if (!parsed || !Array.isArray(parsed.entries)) return null;

  let remoteEtag: string | undefined;
  if (typeof syncProvider.getSyncFileMeta === 'function') {
    const meta = await syncProvider.getSyncFileMeta(matchedPath).catch(() => null);
    if (meta?.eTag) remoteEtag = meta.eTag;
  }

  return {
    schemaVersion: METADATA_CATALOG_SCHEMA_VERSION,
    updatedAt: typeof parsed.updatedAt === 'number' ? parsed.updatedAt : 0,
    ...(remoteEtag ? { remoteEtag } : {}),
    entries: parsed.entries,
  };
}

export async function writeRemoteMetadataCatalog(
  syncProvider: SyncProvider,
  catalog: MetadataCatalogFile,
  sourceProviderOrKey?: BookSourceProvider | string
): Promise<void> {
  const targetPath = getMetadataCatalogPathForSource(sourceProviderOrKey);
  const jsonBytes = new TextEncoder().encode(JSON.stringify(catalog));
  const compressed = await getPlatform().compute.gzipCompress(jsonBytes);
  await syncProvider.writeSyncFile(targetPath, compressed, 'application/gzip');
}

/**
 * Reads `catalogs/metadata-<sourceKey>.json.gz` from the book source when writable,
 * or falls back to the active `SyncProvider` for read-only sources (while still
 * checking the read-only source once if `fallbackSyncProvider` has no catalog yet).
 */
export async function readRemoteMetadataCatalogWithFallback(params: {
  sourceProvider: BookSourceProvider;
  ownSyncProvider?: SyncProvider | null;
  fallbackSyncProvider?: SyncProvider | null;
}): Promise<MetadataCatalogFile | null> {
  const { sourceProvider, ownSyncProvider, fallbackSyncProvider } = params;
  const distinctFallback =
    fallbackSyncProvider && fallbackSyncProvider !== ownSyncProvider ? fallbackSyncProvider : null;

  if (sourceProvider.canWrite === false && distinctFallback) {
    try {
      const fromSync = await readRemoteMetadataCatalog(distinctFallback, sourceProvider);
      if (fromSync) return fromSync;
    } catch {
      // Fall through cleanly if fallback sync provider read fails.
    }
  }

  if (ownSyncProvider) {
    try {
      const fromOwn = await readRemoteMetadataCatalog(ownSyncProvider, sourceProvider);
      if (fromOwn) return fromOwn;
    } catch {
      // Ignore read errors on own source and try fallback below.
    }
  }

  if (sourceProvider.canWrite !== false && distinctFallback) {
    try {
      const fromSync = await readRemoteMetadataCatalog(distinctFallback, sourceProvider);
      if (fromSync) return fromSync;
    } catch {
      // No remote catalog available.
    }
  }

  return null;
}

/**
 * Writes `catalogs/metadata-<sourceKey>.json.gz` to the book source when writable,
 * automatically falling back to the active `SyncProvider` on read-only sources
 * (`canWrite === false` or HTTP `403`/`405` permission failure), or returning `'local-only'`
 * when no writable remote sync provider is connected.
 */
export async function persistMetadataCatalogWithFallback(params: {
  sourceProvider: BookSourceProvider;
  catalog: MetadataCatalogFile;
  ownSyncProvider?: SyncProvider | null;
  fallbackSyncProvider?: SyncProvider | null;
}): Promise<CatalogPersistenceTarget> {
  const { sourceProvider, catalog, ownSyncProvider, fallbackSyncProvider } = params;
  const distinctFallback =
    fallbackSyncProvider && fallbackSyncProvider !== ownSyncProvider ? fallbackSyncProvider : null;

  if (sourceProvider.canWrite !== false && ownSyncProvider) {
    try {
      await writeRemoteMetadataCatalog(ownSyncProvider, catalog, sourceProvider);
      return 'source';
    } catch (err) {
      if (!isReadOnlyPermissionError(err) && !distinctFallback) {
        return 'local-only';
      }
      // Permission / read-only error (403/405) or fallback available -> try active SyncProvider below.
    }
  }

  if (distinctFallback) {
    try {
      await writeRemoteMetadataCatalog(distinctFallback, catalog, sourceProvider);
      return 'sync-provider';
    } catch {
      return 'local-only';
    }
  }

  return 'local-only';
}

/**
 * Ensures the source's metadata catalog is synced into local IndexedDB on other devices when
 * `metadataCatalog.enabled === true`, using `lastIndexedAt` and remote `eTag` checks to skip
 * redundant downloads when the local cache is already up to date.
 */
export async function syncRemoteMetadataCatalogIfNeeded(params: {
  sourceProvider: BookSourceProvider;
  syncProvider: SyncProvider | null;
  fallbackSyncProvider?: SyncProvider | null;
  localCatalog: MetadataCatalogFile | null;
  remoteConfigLastIndexedAt?: number | null;
  skipCloudConfigCheck?: boolean;
}): Promise<MetadataCatalogFile | null> {
  const {
    sourceProvider,
    syncProvider,
    fallbackSyncProvider,
    localCatalog,
    remoteConfigLastIndexedAt,
    skipCloudConfigCheck,
  } = params;

  const distinctFallback =
    fallbackSyncProvider && fallbackSyncProvider !== syncProvider ? fallbackSyncProvider : null;

  const targetSyncProvider =
    sourceProvider.canWrite === false && distinctFallback
      ? distinctFallback
      : (syncProvider ?? distinctFallback);

  if (!targetSyncProvider) return localCatalog;

  const authed = await targetSyncProvider.isAuthenticated().catch(() => false);
  if (!authed) return localCatalog;

  const scopedPath = getMetadataCatalogPathForSource(sourceProvider);
  let shouldDownload = !localCatalog;

  if (localCatalog) {
    // Prefer lightweight metadata checks (`getSyncFileMeta` eTag + optional `cloud-config.json` lastIndexedAt)
    if (typeof targetSyncProvider.getSyncFileMeta === 'function') {
      const remoteMeta = await targetSyncProvider.getSyncFileMeta(scopedPath).catch(() => null);
      if (remoteMeta?.eTag && localCatalog.remoteEtag) {
        shouldDownload = remoteMeta.eTag !== localCatalog.remoteEtag;
      } else if (
        remoteMeta?.mtime &&
        localCatalog.updatedAt > 0 &&
        remoteMeta.mtime > localCatalog.updatedAt
      ) {
        shouldDownload = true;
      }
    }
    if (!shouldDownload) {
      let remoteIndexedAt = remoteConfigLastIndexedAt ?? undefined;
      if (
        remoteIndexedAt === undefined &&
        !skipCloudConfigCheck &&
        typeof sourceProvider.readCloudConfigFile === 'function'
      ) {
        const rawCfg = await sourceProvider.readCloudConfigFile().catch(() => null);
        const parsedCfg = parseCloudConfigJson(rawCfg);
        remoteIndexedAt = parsedCfg?.metadataCatalog.lastIndexedAt;
      }
      if (remoteIndexedAt && remoteIndexedAt > (localCatalog.updatedAt || 0)) {
        shouldDownload = true;
      }
    }
  }

  if (!shouldDownload) {
    return localCatalog;
  }

  const remoteCatalog = await readRemoteMetadataCatalog(targetSyncProvider, sourceProvider).catch(
    () => null
  );
  if (!remoteCatalog) {
    return localCatalog;
  }

  await saveLocalMetadataCatalog(sourceProvider.sourceId, remoteCatalog).catch(() => {});
  notifyMetadataCatalogUpdated(sourceProvider.sourceId);
  return remoteCatalog;
}

/**
 * Walks the cloud source's folder tree via breadth-first search (`concurrency = 5`)
 * and returns all supported book files.
 */
export async function listCloudTreeBookFiles(
  sourceProvider: BookSourceProvider,
  signal?: AbortSignal
): Promise<CloudFileEntry[]> {
  const books: CloudFileEntry[] = [];
  const folderQueue: string[] = [''];
  const visitedFolders = new Set<string>(['']);

  while (folderQueue.length > 0) {
    if (signal?.aborted) {
      throw new DOMException('Aborted', 'AbortError');
    }
    const batch = folderQueue.splice(0, TREE_SCAN_CONCURRENCY);
    const listings = await Promise.all(
      batch.map(async (folderPath) => {
        try {
          return await sourceProvider.listDirectory(folderPath);
        } catch (err) {
          if (err instanceof CloudStorageError && err.code === 'NOT_FOUND') {
            return [];
          }
          throw err;
        }
      })
    );
    for (const items of listings) {
      for (const item of items) {
        const normPath = normalizeRelativePosixPath(item.relativePath);
        if (item.isFolder) {
          const k = normPath.toLowerCase();
          if (!visitedFolders.has(k)) {
            visitedFolders.add(k);
            folderQueue.push(normPath);
          }
        } else if (isSupportedCloudBookFileName(item.name)) {
          books.push({ ...item, relativePath: normPath });
        }
      }
    }
  }

  return books;
}

/**
 * Executes an incremental metadata scan over `plan.toScanFiles`.
 * If cancelled via `signal`, cleanly saves all entries already scanned alongside
 * `plan.unchangedEntries` to both local IndexedDB and remote `metadata-catalog.json.gz`.
 */
export async function runIncrementalMetadataCatalogScan(params: {
  sourceProvider: BookSourceProvider;
  syncProvider?: SyncProvider | null;
  fallbackSyncProvider?: SyncProvider | null;
  plan: MetadataCatalogDiffPlan;
  signal?: AbortSignal;
  onProgress?: (progress: MetadataCatalogScanProgress) => void;
  now?: () => number;
}): Promise<MetadataCatalogScanResult> {
  const {
    sourceProvider,
    syncProvider,
    fallbackSyncProvider,
    plan,
    signal,
    onProgress,
    now = () => Date.now(),
  } = params;
  const { extractCloudBookHeaderMetadata } = await import('@/parsers/metadata/headerMetadata');
  const scanned: MetadataCatalogEntry[] = [];
  const total = plan.toScanFiles.length;
  let cancelled = false;

  for (let i = 0; i < total; i++) {
    if (signal?.aborted) {
      cancelled = true;
      break;
    }
    const file = plan.toScanFiles[i]!;
    onProgress?.({ done: i, total, currentFileName: file.name });

    try {
      const meta = await extractCloudBookHeaderMetadata(sourceProvider, file, signal);
      scanned.push({
        path: normalizeRelativePosixPath(file.relativePath),
        size: file.size,
        lastModified: file.mtime,
        ...(file.eTag ? { etagOrRev: file.eTag } : {}),
        format: meta.format,
        title: meta.title,
        authors: meta.authors,
        ...(meta.series ? { series: meta.series } : {}),
        ...(meta.seriesIndex !== undefined ? { seriesIndex: meta.seriesIndex } : {}),
        ...(meta.language ? { language: meta.language } : {}),
        indexedAt: now(),
      });
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        cancelled = true;
        break;
      }
      // Graceful per-file fallback so one corrupt/locked book never aborts the whole catalog scan
      scanned.push({
        path: normalizeRelativePosixPath(file.relativePath),
        size: file.size,
        lastModified: file.mtime,
        ...(file.eTag ? { etagOrRev: file.eTag } : {}),
        format: file.name.toLowerCase().endsWith('.fb2.zip')
          ? 'fb2.zip'
          : file.name.split('.').pop()?.toLowerCase() || 'book',
        title: file.name.replace(/\.(fb2\.zip|fb2|epub|txt|docx?|rtf|pdf|djvu?|zip|7z|rar)$/i, ''),
        authors: [],
        indexedAt: now(),
      });
    }
    onProgress?.({ done: i + 1, total, currentFileName: file.name });
  }

  const catalog: MetadataCatalogFile = {
    schemaVersion: METADATA_CATALOG_SCHEMA_VERSION,
    updatedAt: now(),
    entries: [...plan.unchangedEntries, ...scanned],
  };

  await saveLocalMetadataCatalog(sourceProvider.sourceId, catalog);
  const persistedTo = await persistMetadataCatalogWithFallback({
    sourceProvider,
    catalog,
    ownSyncProvider: syncProvider,
    fallbackSyncProvider,
  });
  notifyMetadataCatalogUpdated(sourceProvider.sourceId);

  return {
    catalog,
    scannedCount: scanned.length,
    unchangedCount: plan.unchangedEntries.length,
    prunedCount: plan.prunedCount,
    cancelled,
    persistedTo,
  };
}
