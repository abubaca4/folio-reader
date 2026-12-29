import { getFolioDB } from '@/storage/db';
import { joinRelativePosixPath, normalizeRelativePosixPath } from '@/storage/providers';
import {
  METADATA_CATALOG_SCHEMA_VERSION,
  type MetadataCatalogEntry,
  type MetadataCatalogFile,
} from './schema';

const LOCAL_CATALOG_CACHE_PREFIX = '__metadata_catalog_v1_';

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
