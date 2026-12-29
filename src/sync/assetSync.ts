import {
  assetManifestChanged,
  mergeAssetManifests,
  parseRemoteAssetsManifest,
  sortAssetManifest,
  type SyncedAssetManifestEntry,
} from './assets/manifest';
export {
  mergeAssetManifests,
  type MergedAssetManifestPlan,
  type SyncedAssetManifestEntry,
} from './assets/manifest';
import { getPlatform } from '@/platform';
import {
  computeAssetSha256Hex,
  CUSTOM_ASSET_SYNC_MAX_BYTES,
  notifyCustomAssetsChanged,
  registerFontAssetInBrowser,
  unregisterFontAssetFromBrowser,
} from '@/storage/customAssets';
import {
  deleteCustomAsset,
  getCustomAssetRaw,
  listAllCustomAssetRecords,
  putCustomAsset,
} from '@/storage/db';
import { CloudStorageError } from '@/storage/errors';
import { normalizeRelativePosixPath, type SyncProvider } from '@/storage/providers';
import type { CustomAssetRecord } from '@/types/reader';

export const ASSETS_MANIFEST_PATH = 'assets-manifest.json';
const REMOTE_ASSETS_DIR = 'assets';

export interface AssetSyncResult {
  uploaded: number;
  downloaded: number;
  deletedLocally: number;
  deletedRemotely: number;
  skippedOversizedIds: string[];
  failedCount: number;
  warnings: string[];
}

function getRemoteAssetBinaryPath(assetId: string): string {
  return `${REMOTE_ASSETS_DIR}/${normalizeRelativePosixPath(assetId)}`;
}

function isNotFoundSyncError(err: unknown): boolean {
  if (err instanceof CloudStorageError && err.code === 'NOT_FOUND') return true;
  if (err && typeof err === 'object' && 'status' in err) {
    return (err as { status?: number }).status === 404;
  }
  return false;
}

async function buildLocalManifestRecords(): Promise<SyncedAssetManifestEntry[]> {
  const all = await listAllCustomAssetRecords();
  const entries: SyncedAssetManifestEntry[] = [];
  for (const rec of all) {
    let sha256 = rec.sha256 ?? '';
    let size = rec.size ?? 0;
    const updatedAt = rec.updatedAt ?? rec.addedAt ?? 0;

    if (!rec.deleted) {
      const buffer =
        rec.data ??
        (typeof rec.blob?.arrayBuffer === 'function'
          ? await rec.blob.arrayBuffer()
          : new ArrayBuffer(0));
      size = size || buffer.byteLength;
      if (!sha256) {
        sha256 = await computeAssetSha256Hex(buffer);
        await putCustomAsset({
          ...rec,
          data: buffer,
          size,
          sha256,
          updatedAt,
        }).catch(() => {});
      }
    }

    entries.push({
      id: rec.id,
      kind: rec.kind,
      name: rec.name,
      mimeType: rec.mimeType,
      size: rec.deleted ? 0 : size,
      sha256,
      updatedAt,
      ...(rec.deleted ? { deleted: true } : {}),
      fileName: rec.fileName,
    });
  }
  return entries;
}

function deriveFileNameFromEntry(entry: SyncedAssetManifestEntry): string {
  if (entry.fileName) return entry.fileName;
  const extByMime: Record<string, string> = {
    'font/woff2': '.woff2',
    'font/woff': '.woff',
    'font/otf': '.otf',
    'font/ttf': '.ttf',
    'image/png': '.png',
    'image/webp': '.webp',
    'image/jpeg': '.jpg',
  };
  const strippedId = entry.id.replace(/^(font|bg)[-:]/, '');
  if (/\.[a-z0-9]{2,5}$/i.test(strippedId)) return strippedId;
  return `${entry.name}${extByMime[entry.mimeType] ?? ''}`;
}

type AssetSyncStrategy = 'merge' | 'push-local' | 'pull-cloud';
type AssetManifestMap = Map<string, SyncedAssetManifestEntry>;

interface RemoteAssetManifest {
  before: AssetManifestMap;
  final: AssetManifestMap;
}

async function readRemoteManifest(provider: SyncProvider, result: AssetSyncResult) {
  let remoteEntries: SyncedAssetManifestEntry[] = [];
  try {
    const rawManifest = await provider.readSyncFile(ASSETS_MANIFEST_PATH);
    remoteEntries = parseRemoteAssetsManifest(rawManifest);
  } catch (err) {
    if (!isNotFoundSyncError(err)) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn('[AssetSync] Failed to read remote assets-manifest.json:', msg);
      result.failedCount += 1;
      result.warnings.push(`assets-manifest read failed: ${msg}`);
      return null;
    }
  }

  return remoteEntries;
}

function prepareAssetPlan(
  localEntries: SyncedAssetManifestEntry[],
  remoteEntries: SyncedAssetManifestEntry[],
  strategy: AssetSyncStrategy
) {
  const effectiveLocal =
    strategy === 'pull-cloud'
      ? localEntries.filter(
          (l) => !l.deleted && !remoteEntries.some((r) => r.id === l.id && r.deleted)
        )
      : localEntries;
  const effectiveRemote =
    strategy === 'push-local'
      ? remoteEntries.filter((r) => localEntries.some((l) => l.id === r.id))
      : remoteEntries;

  return mergeAssetManifests(effectiveLocal, effectiveRemote);
}

function reportAssetFailure(
  result: AssetSyncResult,
  entry: SyncedAssetManifestEntry,
  operation: string,
  err: unknown
) {
  const msg = err instanceof Error ? err.message : String(err);
  console.warn(`[AssetSync] ${operation} failed for "${entry.id}":`, msg);
  result.failedCount += 1;
  result.warnings.push(`${entry.name}: ${msg}`);
}

async function uploadAssets(
  provider: SyncProvider,
  entries: SyncedAssetManifestEntry[],
  manifest: RemoteAssetManifest,
  result: AssetSyncResult
) {
  for (const entry of entries) {
    try {
      const localRec = await getCustomAssetRaw(entry.id);
      if (!localRec || localRec.deleted) continue;
      const buffer =
        localRec.data ??
        (typeof localRec.blob?.arrayBuffer === 'function'
          ? await localRec.blob.arrayBuffer()
          : null);
      if (!buffer || buffer.byteLength > CUSTOM_ASSET_SYNC_MAX_BYTES) continue;

      await provider.writeSyncFile(
        getRemoteAssetBinaryPath(entry.id),
        new Uint8Array(buffer),
        entry.mimeType
      );
      result.uploaded += 1;
    } catch (err) {
      reportAssetFailure(result, entry, 'Upload', err);
      const previous = manifest.before.get(entry.id);
      if (previous) manifest.final.set(entry.id, previous);
      else manifest.final.delete(entry.id);
    }
  }
}

async function deleteRemoteAssets(
  provider: SyncProvider,
  entries: SyncedAssetManifestEntry[],
  manifest: RemoteAssetManifest,
  result: AssetSyncResult
) {
  for (const entry of entries) {
    try {
      await provider.deleteSyncFile(getRemoteAssetBinaryPath(entry.id));
    } catch (err) {
      if (!isNotFoundSyncError(err)) {
        reportAssetFailure(result, entry, 'Remote delete', err);
        const previous = manifest.before.get(entry.id);
        if (previous) manifest.final.set(entry.id, previous);
        continue;
      }
    }
    result.deletedRemotely += 1;
  }
}

async function downloadAssets(
  provider: SyncProvider,
  entries: SyncedAssetManifestEntry[],
  result: AssetSyncResult
) {
  for (const entry of entries) {
    try {
      const bytes = await provider.readSyncFile(getRemoteAssetBinaryPath(entry.id));
      if (!bytes) {
        result.failedCount += 1;
        result.warnings.push(`${entry.name}: missing binary`);
        continue;
      }
      if (bytes.byteLength > CUSTOM_ASSET_SYNC_MAX_BYTES) {
        result.skippedOversizedIds.push(entry.id);
        continue;
      }
      const copy = new Uint8Array(bytes.byteLength);
      copy.set(bytes);
      const buffer = copy.buffer;
      const computedSha = await getPlatform().compute.sha256Hex(copy);
      const record: CustomAssetRecord = {
        id: entry.id,
        kind: entry.kind,
        name: entry.name,
        fileName: deriveFileNameFromEntry(entry),
        mimeType: entry.mimeType,
        blob: new Blob([buffer], { type: entry.mimeType }),
        data: buffer,
        size: buffer.byteLength,
        sha256: computedSha || entry.sha256,
        addedAt: entry.updatedAt || Date.now(),
        updatedAt: entry.updatedAt || Date.now(),
        deleted: false,
      };
      await putCustomAsset(record);
      if (record.kind === 'font') {
        await registerFontAssetInBrowser(record);
      }
      result.downloaded += 1;
    } catch (err) {
      reportAssetFailure(result, entry, 'Download', err);
    }
  }
}

async function deleteLocalAssets(entries: SyncedAssetManifestEntry[], result: AssetSyncResult) {
  for (const entry of entries) {
    try {
      const existing = await getCustomAssetRaw(entry.id);
      if (existing && !existing.deleted) {
        if (existing.kind === 'font') {
          unregisterFontAssetFromBrowser(existing.id);
        }
        await putCustomAsset({
          ...existing,
          deleted: true,
          size: 0,
          updatedAt: entry.updatedAt,
          blob: new Blob([], { type: existing.mimeType }),
          data: new ArrayBuffer(0),
        });
        result.deletedLocally += 1;
      } else if (!existing) {
        await deleteCustomAsset(entry.id).catch(() => {});
      }
    } catch (err) {
      reportAssetFailure(result, entry, 'Local delete', err);
    }
  }
}

async function writeRemoteManifest(
  provider: SyncProvider,
  manifest: RemoteAssetManifest,
  result: AssetSyncResult
) {
  const entries = sortAssetManifest(Array.from(manifest.final.values()));
  if (!assetManifestChanged(entries, manifest.before)) return;
  try {
    const bytes = new TextEncoder().encode(JSON.stringify({ entries }));
    await provider.writeSyncFile(ASSETS_MANIFEST_PATH, bytes, 'application/json');
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.warn('[AssetSync] Failed to write remote assets-manifest.json:', msg);
    result.failedCount += 1;
    result.warnings.push(`assets-manifest write failed: ${msg}`);
  }
}

/**
 * Performs delta sync of `assets-manifest.json` and `assets/<id>` binary payloads
 * against the active `SyncProvider`. Single-asset failures are isolated and reported
 * as concise warnings without breaking reading progress/settings sync.
 */
export async function syncCustomAssetsWithProvider(
  provider: SyncProvider,
  strategy: AssetSyncStrategy = 'merge'
): Promise<AssetSyncResult> {
  const result: AssetSyncResult = {
    uploaded: 0,
    downloaded: 0,
    deletedLocally: 0,
    deletedRemotely: 0,
    skippedOversizedIds: [],
    failedCount: 0,
    warnings: [],
  };

  const remoteEntries = await readRemoteManifest(provider, result);
  if (!remoteEntries) return result;
  const localEntries = await buildLocalManifestRecords();
  const plan = prepareAssetPlan(localEntries, remoteEntries, strategy);
  result.skippedOversizedIds = [...plan.oversizedLocalIds];

  // Failed remote operations must keep the previous manifest entry.
  const manifest: RemoteAssetManifest = {
    before: new Map(remoteEntries.map((entry) => [entry.id, entry])),
    final: new Map(plan.mergedEntries.map((entry) => [entry.id, entry])),
  };
  if (strategy !== 'pull-cloud') {
    await uploadAssets(provider, plan.toUpload, manifest, result);
    await deleteRemoteAssets(provider, plan.toDeleteRemotely, manifest, result);
  }
  await downloadAssets(provider, plan.toDownload, result);
  await deleteLocalAssets(plan.toDeleteLocally, result);
  if (strategy !== 'pull-cloud') await writeRemoteManifest(provider, manifest, result);

  if (result.downloaded || result.deletedLocally) notifyCustomAssetsChanged();
  return result;
}
