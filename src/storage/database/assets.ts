import type { CustomAssetRecord } from '@/types/reader';
import { getFolioDB, type CoverThumbnailRecord } from './schema';
import { hydrateBlobRecord, supportsBlobStructuredClone } from './blobRecords';

const coverThumbnailListeners = new Set<() => void>();

export function subscribeCoverThumbnailsUpdated(listener: () => void): () => void {
  coverThumbnailListeners.add(listener);
  return () => {
    coverThumbnailListeners.delete(listener);
  };
}

export function notifyCoverThumbnailsUpdated(): void {
  for (const listener of coverThumbnailListeners) {
    listener();
  }
}

export async function putCoverThumbnail(record: CoverThumbnailRecord): Promise<void> {
  const id = record.bookId.trim();
  if (!id) return;
  const stored = { ...record, bookId: id, revision: crypto.randomUUID() };
  const payload: CoverThumbnailRecord = supportsBlobStructuredClone()
    ? stored
    : {
        ...stored,
        data:
          record.data ??
          (record.blob && typeof record.blob.arrayBuffer === 'function'
            ? await record.blob.arrayBuffer()
            : undefined),
      };
  const db = await getFolioDB();
  await db.put('coverThumbnails', payload);
  notifyCoverThumbnailsUpdated();
}

export async function getCoverThumbnail(bookId: string): Promise<CoverThumbnailRecord | undefined> {
  const id = bookId.trim();
  if (!id) return undefined;
  const db = await getFolioDB();
  return hydrateBlobRecord(await db.get('coverThumbnails', id));
}

export async function getAllCoverThumbnails(): Promise<CoverThumbnailRecord[]> {
  const db = await getFolioDB();
  const rows = await db.getAll('coverThumbnails');
  const hydrated: CoverThumbnailRecord[] = [];
  for (const row of rows) {
    const rec = hydrateBlobRecord(row);
    if (rec) hydrated.push(rec);
  }
  return hydrated;
}

export async function deleteCoverThumbnail(bookId: string): Promise<void> {
  const id = bookId.trim();
  if (!id) return;
  const db = await getFolioDB();
  const existingKey = await db.getKey('coverThumbnails', id);
  if (existingKey === undefined) return;
  await db.delete('coverThumbnails', id);
  notifyCoverThumbnailsUpdated();
}

export async function deleteCoverThumbnailsBySourcePathKey(
  sourcePathKey: string,
  exceptBookId?: string
): Promise<number> {
  const cleanKey = sourcePathKey.trim().toLowerCase();
  if (!cleanKey) return 0;
  const db = await getFolioDB();
  const tx = db.transaction('coverThumbnails', 'readwrite');
  const exclude = exceptBookId?.trim();
  let deleted = 0;
  let cursor = await tx.store.openCursor();
  while (cursor) {
    if (cursor.value.sourcePathKey?.toLowerCase() === cleanKey && cursor.primaryKey !== exclude) {
      await cursor.delete();
      deleted += 1;
    }
    cursor = await cursor.continue();
  }
  await tx.done;
  if (deleted > 0) {
    notifyCoverThumbnailsUpdated();
  }
  return deleted;
}

export async function putCustomAsset(asset: CustomAssetRecord): Promise<void> {
  const needsArrayBuffer = asset.kind === 'font' || !supportsBlobStructuredClone();
  const data =
    asset.data ??
    (needsArrayBuffer && !asset.deleted && typeof asset.blob?.arrayBuffer === 'function'
      ? await asset.blob.arrayBuffer()
      : undefined);
  const size = asset.size ?? data?.byteLength ?? asset.blob?.size ?? 0;
  const record: CustomAssetRecord = {
    ...asset,
    size,
    updatedAt: asset.updatedAt ?? asset.addedAt ?? Date.now(),
    data,
  };
  const db = await getFolioDB();
  await db.put('customAssets', record);
}

export async function getCustomAssetRaw(id: string): Promise<CustomAssetRecord | undefined> {
  const db = await getFolioDB();
  return hydrateBlobRecord(await db.get('customAssets', id));
}

export async function getCustomAsset(id: string): Promise<CustomAssetRecord | undefined> {
  const rec = await getCustomAssetRaw(id);
  if (!rec || rec.deleted) return undefined;
  return rec;
}

export async function listCustomAssets(kind?: 'font' | 'background'): Promise<CustomAssetRecord[]> {
  const db = await getFolioDB();
  const rows = kind
    ? await db.getAllFromIndex('customAssets', 'by-kind', kind)
    : await db.getAll('customAssets');
  return rows
    .filter((row) => !row.deleted)
    .map((row) => hydrateBlobRecord(row)!)
    .sort((a, b) => b.addedAt - a.addedAt);
}

export async function listAllCustomAssetRecords(): Promise<CustomAssetRecord[]> {
  const db = await getFolioDB();
  const rows = await db.getAll('customAssets');
  return rows.map((row) => hydrateBlobRecord(row)!);
}

export async function deleteCustomAsset(id: string, options?: { purge?: boolean }): Promise<void> {
  const db = await getFolioDB();
  if (options?.purge) {
    await db.delete('customAssets', id);
    return;
  }
  const existing = await db.get('customAssets', id);
  if (!existing) return;
  const now = Date.now();
  const tombstone: CustomAssetRecord = {
    ...existing,
    deleted: true,
    size: 0,
    updatedAt: Math.max(now, (existing.updatedAt ?? existing.addedAt ?? 0) + 1),
    blob: new Blob([], { type: existing.mimeType }),
    data: new ArrayBuffer(0),
  };
  await db.put('customAssets', tombstone);
}
