import { fallbackCatalogMetadata } from '@/parsers/metadata/catalogMetadata';
import { getPlatform } from '@/platform';
import {
  computeCatalogSourceKey,
  getMetadataCatalogSyncPath,
  parseCloudConfigJson,
} from '@/storage/cloudConfig';
import { CloudStorageError } from '@/storage/errors';
import {
  type BookSourceProvider,
  type CatalogSourceIdentity,
  type CloudFileEntry,
  isSupportedCloudBookFileName,
  normalizeRelativePosixPath,
  type SyncProvider,
} from '@/storage/providers';

import { notifyMetadataCatalogUpdated, saveLocalMetadataCatalog } from './catalog/localCatalog';
import {
  METADATA_CATALOG_SCHEMA_VERSION,
  type MetadataCatalogEntry,
  type MetadataCatalogFile,
} from './catalog/schema';

export {
  getLocalMetadataCatalog,
  notifyMetadataCatalogUpdated,
  saveLocalMetadataCatalog,
  subscribeMetadataCatalogUpdated,
  updateLocalMetadataCatalogOnDeleteOrRename,
} from './catalog/localCatalog';
export type { MetadataCatalogEntry, MetadataCatalogFile } from './catalog/schema';

export const METADATA_CATALOG_PATH = 'metadata-catalog.json.gz';
const TREE_SCAN_CONCURRENCY = 5;

function resolveMetadataCatalogSourceIdentity(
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

function isReadOnlyPermissionError(err: unknown): boolean {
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

  if (
    localCatalog &&
    !(await hasNewerRemoteCatalog(
      targetSyncProvider,
      sourceProvider,
      localCatalog,
      remoteConfigLastIndexedAt,
      skipCloudConfigCheck
    ))
  )
    return localCatalog;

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

async function hasNewerRemoteCatalog(
  provider: SyncProvider,
  sourceProvider: BookSourceProvider,
  local: MetadataCatalogFile,
  indexedAt?: number | null,
  skipCloudConfigCheck?: boolean
): Promise<boolean> {
  const scopedPath = getMetadataCatalogPathForSource(sourceProvider);
  if (await hasNewerCatalogFile(provider, local, scopedPath)) return true;

  let remoteIndexedAt = indexedAt ?? undefined;
  if (
    remoteIndexedAt === undefined &&
    !skipCloudConfigCheck &&
    typeof sourceProvider.readCloudConfigFile === 'function'
  ) {
    const rawConfig = await sourceProvider.readCloudConfigFile().catch(() => null);
    remoteIndexedAt = parseCloudConfigJson(rawConfig)?.metadataCatalog.lastIndexedAt;
  }
  return Boolean(remoteIndexedAt && remoteIndexedAt > (local.updatedAt || 0));
}

async function hasNewerCatalogFile(
  provider: SyncProvider,
  local: MetadataCatalogFile,
  scopedPath: string
): Promise<boolean> {
  if (typeof provider.getSyncFileMeta !== 'function') return false;
  const remote = await provider.getSyncFileMeta(scopedPath).catch(() => null);
  if (remote?.eTag && local.remoteEtag) return remote.eTag !== local.remoteEtag;
  return Boolean(remote?.mtime && local.updatedAt > 0 && remote.mtime > local.updatedAt);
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
    for (const items of listings) collectCloudBookFiles(items, books, folderQueue, visitedFolders);
  }

  return books;
}

function collectCloudBookFiles(
  items: CloudFileEntry[],
  books: CloudFileEntry[],
  folderQueue: string[],
  visitedFolders: Set<string>
) {
  for (const item of items) {
    const path = normalizeRelativePosixPath(item.relativePath);
    if (!item.isFolder) {
      if (isSupportedCloudBookFileName(item.name)) books.push({ ...item, relativePath: path });
      continue;
    }
    const key = path.toLowerCase();
    if (visitedFolders.has(key)) continue;
    visitedFolders.add(key);
    folderQueue.push(path);
  }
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
      scanned.push({
        path: normalizeRelativePosixPath(file.relativePath),
        size: file.size,
        lastModified: file.mtime,
        ...(file.eTag ? { etagOrRev: file.eTag } : {}),
        ...fallbackCatalogMetadata(file.name),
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
