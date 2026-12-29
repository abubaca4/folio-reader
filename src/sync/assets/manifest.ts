import { CUSTOM_ASSET_SYNC_MAX_BYTES } from '@/storage/customAssets';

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

function nonBlankString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined;
}

function finiteNumber(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

function normalizeManifestEntry(raw: unknown): SyncedAssetManifestEntry | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Partial<SyncedAssetManifestEntry>;
  const id = nonBlankString(obj.id)?.trim();
  const kind = obj.kind;
  if (!id || (kind !== 'font' && kind !== 'background')) return null;
  return {
    id,
    kind,
    name: nonBlankString(obj.name) ?? id,
    mimeType: nonBlankString(obj.mimeType) ?? 'application/octet-stream',
    size: Math.max(0, finiteNumber(obj.size)),
    sha256: nonBlankString(obj.sha256)?.trim().toLowerCase() ?? '',
    updatedAt: finiteNumber(obj.updatedAt),
    deleted: Boolean(obj.deleted),
    fileName: nonBlankString(obj.fileName),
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
    keepLatestEntry(map, norm);
  }
  return Array.from(map.values());
}

function keepLatestEntry(
  map: Map<string, SyncedAssetManifestEntry>,
  entry: SyncedAssetManifestEntry
) {
  const previous = map.get(entry.id);
  if (!previous || entry.updatedAt >= previous.updatedAt) map.set(entry.id, entry);
}

function collectManifestEntries(entries: readonly SyncedAssetManifestEntry[], maxBytes: number) {
  const byId = new Map<string, SyncedAssetManifestEntry>();
  const oversizedIds: string[] = [];
  for (const entry of entries) {
    if (!entry.deleted && entry.size > maxBytes) {
      oversizedIds.push(entry.id);
    } else {
      keepLatestEntry(byId, entry);
    }
  }
  return { byId, oversizedIds };
}

type AssetTransfer = 'toUpload' | 'toDownload' | 'toDeleteLocally' | 'toDeleteRemotely';

function selectAssetWinner(local?: SyncedAssetManifestEntry, remote?: SyncedAssetManifestEntry) {
  // A local entry wins equal timestamps, including a tie between an active asset and a tombstone.
  if (!local) return { entry: remote, isLocal: false };
  if (!remote) return { entry: local, isLocal: true };
  const isLocal =
    !local.deleted && remote.deleted
      ? !(remote.updatedAt > local.updatedAt)
      : local.updatedAt >= remote.updatedAt;
  return { entry: isLocal ? local : remote, isLocal };
}

function reconcileAsset(
  local?: SyncedAssetManifestEntry,
  remote?: SyncedAssetManifestEntry
):
  | {
      entry: SyncedAssetManifestEntry;
      transfer?: { kind: AssetTransfer; entry: SyncedAssetManifestEntry };
    }
  | undefined {
  const { entry, isLocal } = selectAssetWinner(local, remote);
  if (!entry) return;
  const other = isLocal ? remote : local;
  if (entry.deleted) {
    return {
      entry: { ...entry, deleted: true },
      transfer:
        other && !other.deleted
          ? { kind: isLocal ? 'toDeleteRemotely' : 'toDeleteLocally', entry }
          : undefined,
    };
  }
  if (other && !other.deleted && entry.sha256 && entry.sha256 === other.sha256) return { entry };
  return { entry, transfer: { kind: isLocal ? 'toUpload' : 'toDownload', entry } };
}

export function sortAssetManifest(entries: SyncedAssetManifestEntry[]): SyncedAssetManifestEntry[] {
  return entries.sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));
}

export function assetManifestChanged(
  entries: readonly SyncedAssetManifestEntry[],
  previous: ReadonlyMap<string, SyncedAssetManifestEntry>
): boolean {
  return (
    entries.length !== previous.size ||
    entries.some((entry) => !entriesMatchSemantically(entry, previous.get(entry.id)))
  );
}

/**
 * Reconcile asset transfers by latest update time, including deletion markers.
 * Matching SHA-256 values skip binary transfers and oversized files remain local.
 */
export function mergeAssetManifests(
  localEntries: readonly SyncedAssetManifestEntry[],
  remoteEntries: readonly SyncedAssetManifestEntry[],
  options?: { maxBytes?: number }
): MergedAssetManifestPlan {
  const maxBytes = options?.maxBytes ?? CUSTOM_ASSET_SYNC_MAX_BYTES;
  const local = collectManifestEntries(localEntries, maxBytes);
  const remote = collectManifestEntries(remoteEntries, maxBytes);
  const plan: MergedAssetManifestPlan = {
    mergedEntries: [],
    toUpload: [],
    toDownload: [],
    toDeleteLocally: [],
    toDeleteRemotely: [],
    oversizedLocalIds: local.oversizedIds,
    oversizedRemoteIds: remote.oversizedIds,
    remoteChanged: false,
  };
  for (const id of new Set([...local.byId.keys(), ...remote.byId.keys()])) {
    const winner = reconcileAsset(local.byId.get(id), remote.byId.get(id));
    if (!winner) continue;
    plan.mergedEntries.push(winner.entry);
    if (winner.transfer) plan[winner.transfer.kind].push(winner.transfer.entry);
  }
  sortAssetManifest(plan.mergedEntries);
  plan.remoteChanged = assetManifestChanged(plan.mergedEntries, remote.byId);
  return plan;
}
