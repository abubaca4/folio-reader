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
export const REMOTE_ASSETS_DIR = 'assets';

export interface SyncedAssetManifestEntry {
  id: string;
  kind: 'font' | 'background';
  name: string;
  mimeType: string;
  size: number;
  sha256: string;
  updatedAt: number;
  deleted?: boolean;
  fileName?: string;
}

export interface AssetManifestPayload {
  entries: SyncedAssetManifestEntry[];
}

export interface MergedAssetManifestPlan {
  mergedEntries: SyncedAssetManifestEntry[];
  toUpload: SyncedAssetManifestEntry[];
  toDownload: SyncedAssetManifestEntry[];
  toDeleteLocally: SyncedAssetManifestEntry[];
  toDeleteRemotely: SyncedAssetManifestEntry[];
  oversizedLocalIds: string[];
  oversizedRemoteIds: string[];
  remoteChanged: boolean;
}

export interface AssetSyncResult {
  uploaded: number;
  downloaded: number;
  deletedLocally: number;
  deletedRemotely: number;
  skippedOversizedIds: string[];
  failedCount: number;
  warnings: string[];
}

export function getRemoteAssetBinaryPath(assetId: string): string {
  return `${REMOTE_ASSETS_DIR}/${normalizeRelativePosixPath(assetId)}`;
}

function isNotFoundSyncError(err: unknown): boolean {
  if (err instanceof CloudStorageError && err.code === 'NOT_FOUND') return true;
  if (err && typeof err === 'object' && 'status' in err) {
    return (err as { status?: number }).status === 404;
  }
  return false;
}

function entriesMatchSemantically(
  a: SyncedAssetManifestEntry | undefined,
  b: SyncedAssetManifestEntry | undefined
): boolean {
  if (!a || !b) return false;
  return (
    a.id === b.id &&
    a.kind === b.kind &&
    a.name === b.name &&
    a.mimeType === b.mimeType &&
    a.size === b.size &&
    a.sha256 === b.sha256 &&
    a.updatedAt === b.updatedAt &&
    Boolean(a.deleted) === Boolean(b.deleted)
  );
}

function normalizeManifestEntry(raw: unknown): SyncedAssetManifestEntry | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Partial<SyncedAssetManifestEntry>;
  const id = typeof obj.id === 'string' ? obj.id.trim() : '';
  const kind = obj.kind === 'font' || obj.kind === 'background' ? obj.kind : null;
  if (!id || !kind) return null;
  return {
    id,
    kind,
    name: typeof obj.name === 'string' && obj.name.trim() ? obj.name : id,
    mimeType:
      typeof obj.mimeType === 'string' && obj.mimeType.trim()
        ? obj.mimeType
        : 'application/octet-stream',
    size: typeof obj.size === 'number' && Number.isFinite(obj.size) ? Math.max(0, obj.size) : 0,
    sha256: typeof obj.sha256 === 'string' ? obj.sha256.trim().toLowerCase() : '',
    updatedAt:
      typeof obj.updatedAt === 'number' && Number.isFinite(obj.updatedAt) ? obj.updatedAt : 0,
    deleted: Boolean(obj.deleted),
    fileName: typeof obj.fileName === 'string' && obj.fileName.trim() ? obj.fileName : undefined,
  };
}

export function parseRemoteAssetsManifest(raw: Uint8Array | null): SyncedAssetManifestEntry[] {
  if (!raw || raw.byteLength === 0) return [];
  const text = new TextDecoder().decode(raw);
  const parsed = JSON.parse(text) as
    | SyncedAssetManifestEntry[]
    | { entries?: SyncedAssetManifestEntry[] };
  const list = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === 'object' && Array.isArray(parsed.entries)
      ? parsed.entries
      : [];
  const map = new Map<string, SyncedAssetManifestEntry>();
  for (const item of list) {
    const norm = normalizeManifestEntry(item);
    if (!norm) continue;
    const prev = map.get(norm.id);
    if (!prev || norm.updatedAt >= prev.updatedAt) {
      map.set(norm.id, norm);
    }
  }
  return Array.from(map.values());
}

/**
 * Pure manifest delta reconciliation for custom fonts and background textures.
 * Newer `updatedAt` wins, `deleted: true` tombstones propagate deletions cleanly,
 * assets matching `sha256` avoid redundant binary transfers, and files > 10 MB are excluded.
 */
export function mergeAssetManifests(
  localEntries: readonly SyncedAssetManifestEntry[],
  remoteEntries: readonly SyncedAssetManifestEntry[],
  options?: { maxBytes?: number }
): MergedAssetManifestPlan {
  const maxBytes = options?.maxBytes ?? CUSTOM_ASSET_SYNC_MAX_BYTES;
  const localMap = new Map<string, SyncedAssetManifestEntry>();
  const remoteMap = new Map<string, SyncedAssetManifestEntry>();
  const oversizedLocalIds: string[] = [];
  const oversizedRemoteIds: string[] = [];

  for (const entry of localEntries) {
    if (!entry.deleted && entry.size > maxBytes) {
      oversizedLocalIds.push(entry.id);
      continue;
    }
    const prev = localMap.get(entry.id);
    if (!prev || entry.updatedAt >= prev.updatedAt) {
      localMap.set(entry.id, entry);
    }
  }

  for (const entry of remoteEntries) {
    if (!entry.deleted && entry.size > maxBytes) {
      oversizedRemoteIds.push(entry.id);
      continue;
    }
    const prev = remoteMap.get(entry.id);
    if (!prev || entry.updatedAt >= prev.updatedAt) {
      remoteMap.set(entry.id, entry);
    }
  }

  const allIds = new Set<string>([...localMap.keys(), ...remoteMap.keys()]);
  const mergedEntries: SyncedAssetManifestEntry[] = [];
  const toUpload: SyncedAssetManifestEntry[] = [];
  const toDownload: SyncedAssetManifestEntry[] = [];
  const toDeleteLocally: SyncedAssetManifestEntry[] = [];
  const toDeleteRemotely: SyncedAssetManifestEntry[] = [];

  for (const id of allIds) {
    const local = localMap.get(id);
    const remote = remoteMap.get(id);

    if (local && !remote) {
      if (local.deleted) {
        // Keep tombstone only if syncing with an existing manifest? Including local tombstone ensures
        // any third device with stale local copy also deletes cleanly if needed; no binary upload/delete needed.
        mergedEntries.push({ ...local, deleted: true });
      } else {
        mergedEntries.push(local);
        toUpload.push(local);
      }
      continue;
    }

    if (!local && remote) {
      if (remote.deleted) {
        mergedEntries.push({ ...remote, deleted: true });
      } else {
        mergedEntries.push(remote);
        toDownload.push(remote);
      }
      continue;
    }

    if (!local || !remote) continue;

    if (local.deleted && remote.deleted) {
      mergedEntries.push(
        local.updatedAt >= remote.updatedAt
          ? { ...local, deleted: true }
          : { ...remote, deleted: true }
      );
      continue;
    }

    if (local.deleted && !remote.deleted) {
      if (local.updatedAt >= remote.updatedAt) {
        mergedEntries.push({ ...local, deleted: true });
        toDeleteRemotely.push(local);
      } else {
        mergedEntries.push(remote);
        toDownload.push(remote);
      }
      continue;
    }

    if (!local.deleted && remote.deleted) {
      if (remote.updatedAt > local.updatedAt) {
        mergedEntries.push({ ...remote, deleted: true });
        toDeleteLocally.push(remote);
      } else {
        mergedEntries.push(local);
        toUpload.push(local);
      }
      continue;
    }

    // Both active (non-deleted)
    if (local.sha256 && remote.sha256 && local.sha256 === remote.sha256) {
      mergedEntries.push(local.updatedAt >= remote.updatedAt ? local : remote);
      continue;
    }

    if (local.updatedAt >= remote.updatedAt) {
      mergedEntries.push(local);
      toUpload.push(local);
    } else {
      mergedEntries.push(remote);
      toDownload.push(remote);
    }
  }

  mergedEntries.sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));

  const remoteChanged =
    mergedEntries.length !== remoteMap.size ||
    mergedEntries.some((entry) => !entriesMatchSemantically(entry, remoteMap.get(entry.id)));

  return {
    mergedEntries,
    toUpload,
    toDownload,
    toDeleteLocally,
    toDeleteRemotely,
    oversizedLocalIds,
    oversizedRemoteIds,
    remoteChanged,
  };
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

/**
 * Performs delta sync of `assets-manifest.json` and `assets/<id>` binary payloads
 * against the active `SyncProvider`. Single-asset failures are isolated and reported
 * as concise warnings without breaking reading progress/settings sync.
 */
export async function syncCustomAssetsWithProvider(
  provider: SyncProvider,
  strategy: 'merge' | 'push-local' | 'pull-cloud' = 'merge'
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
      return result;
    }
  }

  const localEntries = await buildLocalManifestRecords();

  // Shape effective inputs cleanly by strategy while keeping pure merge helper intact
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

  const plan = mergeAssetManifests(effectiveLocal, effectiveRemote);
  result.skippedOversizedIds = [...plan.oversizedLocalIds];

  // Track which merged entries actually succeeded on remote so a failed upload never poisons manifest.
  const remoteMapBefore = new Map(remoteEntries.map((e) => [e.id, e]));
  const finalRemoteMap = new Map(plan.mergedEntries.map((e) => [e.id, e]));
  let uiAssetsChanged = false;

  // 1. Uploads
  if (strategy !== 'pull-cloud') {
    for (const entry of plan.toUpload) {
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
        const msg = err instanceof Error ? err.message : String(err);
        console.warn(`[AssetSync] Upload failed for "${entry.id}":`, msg);
        result.failedCount += 1;
        result.warnings.push(`${entry.name}: ${msg}`);
        const prevRemote = remoteMapBefore.get(entry.id);
        if (prevRemote) {
          finalRemoteMap.set(entry.id, prevRemote);
        } else {
          finalRemoteMap.delete(entry.id);
        }
      }
    }

    // 2. Remote deletions (for newer local tombstones)
    for (const delEntry of plan.toDeleteRemotely) {
      try {
        await provider.deleteSyncFile(getRemoteAssetBinaryPath(delEntry.id));
        result.deletedRemotely += 1;
      } catch (err) {
        if (isNotFoundSyncError(err)) {
          result.deletedRemotely += 1;
        } else {
          const msg = err instanceof Error ? err.message : String(err);
          console.warn(`[AssetSync] Remote delete failed for "${delEntry.id}":`, msg);
          result.failedCount += 1;
          result.warnings.push(`${delEntry.name}: ${msg}`);
          const prevRemote = remoteMapBefore.get(delEntry.id);
          if (prevRemote) {
            finalRemoteMap.set(delEntry.id, prevRemote);
          }
        }
      }
    }
  }

  // 3. Downloads
  for (const entry of plan.toDownload) {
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
      uiAssetsChanged = true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(`[AssetSync] Download failed for "${entry.id}":`, msg);
      result.failedCount += 1;
      result.warnings.push(`${entry.name}: ${msg}`);
    }
  }

  // 4. Local deletions (from newer remote tombstones)
  for (const entry of plan.toDeleteLocally) {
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
        uiAssetsChanged = true;
      } else if (!existing) {
        await deleteCustomAsset(entry.id).catch(() => {});
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(`[AssetSync] Local delete failed for "${entry.id}":`, msg);
      result.failedCount += 1;
      result.warnings.push(`${entry.name}: ${msg}`);
    }
  }

  // 5. Write remote assets-manifest.json ONLY when finalRemoteMap differs from initial remoteEntries
  if (strategy !== 'pull-cloud') {
    const finalRemoteList = Array.from(finalRemoteMap.values()).sort(
      (a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id)
    );
    const shouldWriteManifest =
      finalRemoteList.length !== remoteMapBefore.size ||
      finalRemoteList.some((e) => !entriesMatchSemantically(e, remoteMapBefore.get(e.id)));

    if (shouldWriteManifest) {
      try {
        const bytes = new TextEncoder().encode(JSON.stringify({ entries: finalRemoteList }));
        await provider.writeSyncFile(ASSETS_MANIFEST_PATH, bytes, 'application/json');
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.warn('[AssetSync] Failed to write remote assets-manifest.json:', msg);
        result.failedCount += 1;
        result.warnings.push(`assets-manifest write failed: ${msg}`);
      }
    }
  }

  if (uiAssetsChanged) {
    notifyCustomAssetsChanged();
  }

  return result;
}
