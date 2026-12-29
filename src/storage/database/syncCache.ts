import type { ProgressIndexEntry } from '@/sync/bookIdentity';
import { getFolioDB } from './schema';
import {
  advanceProgressIndexRevision,
  SYNC_CACHE_INDEX_IDB_KEY,
  SYNC_CACHE_TOMBSTONES_IDB_KEY,
} from './syncCacheKeys';

const SYNC_CACHE_BASELINE_PREFIX = 'baseline:';
const LAST_SYNC_AT_STORAGE_KEY = 'folio-reader-last-sync-at-v1';
const LAST_SYNC_MAP_STORAGE_KEY = 'folio-reader-last-sync-map-v1';
function readPersistedLastSyncMap(): Record<string, number> {
  try {
    if (typeof window !== 'undefined' && typeof window.localStorage?.getItem === 'function') {
      const raw = window.localStorage.getItem(LAST_SYNC_MAP_STORAGE_KEY);
      if (!raw) return {};
      const parsed = JSON.parse(raw) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
      return collectTimestamps(parsed);
    }
  } catch {
    // Ignore storage read errors.
  }
  return {};
}

export function readPersistedLastSyncAt(backendId: string | null): number | null {
  if (!backendId) return null;
  const map = readPersistedLastSyncMap();
  return map[backendId] ?? null;
}

export function writePersistedLastSyncAt(backendId: string | null, ts: number | null): void {
  try {
    if (typeof window !== 'undefined' && typeof window.localStorage?.setItem === 'function') {
      if (!backendId) {
        if (ts === null) {
          window.localStorage.removeItem(LAST_SYNC_MAP_STORAGE_KEY);
          window.localStorage.removeItem(LAST_SYNC_AT_STORAGE_KEY);
        }
        return;
      }
      const map = readPersistedLastSyncMap();
      if (ts && ts > 0) {
        map[backendId] = ts;
      } else {
        delete map[backendId];
      }
      if (Object.keys(map).length === 0) {
        window.localStorage.removeItem(LAST_SYNC_MAP_STORAGE_KEY);
      } else {
        window.localStorage.setItem(LAST_SYNC_MAP_STORAGE_KEY, JSON.stringify(map));
      }
    }
  } catch {
    // Ignore storage write errors.
  }
}

export function deletePersistedLastSyncAt(backendId: string): void {
  if (!backendId.trim()) return;
  writePersistedLastSyncAt(backendId, null);
}

export interface SyncBackendBaseline {
  backendId: string;
  entries: ProgressIndexEntry[];
  tombstones: Record<string, number>;
  lastSyncAt: number;
  settingsUpdatedAt?: number;
  remoteEtag?: string;
}

export async function getSyncBackendBaseline(
  backendId: string
): Promise<SyncBackendBaseline | null> {
  if (!backendId.trim()) return null;
  const db = await getFolioDB();
  const row = await db.get('syncCache', `${SYNC_CACHE_BASELINE_PREFIX}${backendId}`);
  const raw = row?.value;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return null;
  }
  const obj = raw as Partial<SyncBackendBaseline>;
  return {
    backendId: typeof obj.backendId === 'string' && obj.backendId ? obj.backendId : backendId,
    entries: Array.isArray(obj.entries) ? (obj.entries as ProgressIndexEntry[]) : [],
    tombstones: parseTombstones(obj.tombstones),
    lastSyncAt:
      typeof obj.lastSyncAt === 'number' && Number.isFinite(obj.lastSyncAt) && obj.lastSyncAt > 0
        ? obj.lastSyncAt
        : 0,
    settingsUpdatedAt:
      typeof obj.settingsUpdatedAt === 'number' && Number.isFinite(obj.settingsUpdatedAt)
        ? obj.settingsUpdatedAt
        : undefined,
    remoteEtag: typeof obj.remoteEtag === 'string' ? obj.remoteEtag : undefined,
  };
}

export async function putSyncBackendBaseline(baseline: SyncBackendBaseline): Promise<void> {
  if (!baseline.backendId.trim()) return;
  const db = await getFolioDB();
  await db.put('syncCache', {
    key: `${SYNC_CACHE_BASELINE_PREFIX}${baseline.backendId}`,
    value: baseline,
    updatedAt: Date.now(),
  });
}

export async function deleteSyncBackendBaseline(backendId: string): Promise<void> {
  if (!backendId.trim()) return;
  const db = await getFolioDB();
  await db.delete('syncCache', `${SYNC_CACHE_BASELINE_PREFIX}${backendId}`);
}

export async function getPersistedTombstones(): Promise<Record<string, number>> {
  const db = await getFolioDB();
  const row = await db.get('syncCache', SYNC_CACHE_TOMBSTONES_IDB_KEY);
  const raw = row?.value;
  return parseTombstones(raw);
}

function parseTombstones(raw: unknown): Record<string, number> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {};
  }
  return collectTimestamps(raw);
}

export function collectTimestamps(raw: object): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [bookId, ts] of Object.entries(raw)) {
    if (typeof ts === 'number' && Number.isFinite(ts) && ts > 0) {
      out[bookId] = ts;
    }
  }
  return out;
}

export async function putPersistedTombstones(tombstones: Record<string, number>): Promise<void> {
  const db = await getFolioDB();
  await db.put('syncCache', {
    key: SYNC_CACHE_TOMBSTONES_IDB_KEY,
    value: tombstones,
    updatedAt: Date.now(),
  });
}

export async function getPersistedProgressIndex(): Promise<ProgressIndexEntry[]> {
  const db = await getFolioDB();
  const row = await db.get('syncCache', SYNC_CACHE_INDEX_IDB_KEY);
  return Array.isArray(row?.value) ? (row.value as ProgressIndexEntry[]) : [];
}

export async function putPersistedProgressIndex(entries: ProgressIndexEntry[]): Promise<void> {
  const db = await getFolioDB();
  await db.put('syncCache', {
    key: SYNC_CACHE_INDEX_IDB_KEY,
    value: entries,
    updatedAt: Date.now(),
  });
  advanceProgressIndexRevision();
}

export async function clearPersistedSyncCache(): Promise<void> {
  const db = await getFolioDB();
  await db.clear('syncCache');
  advanceProgressIndexRevision();
}
