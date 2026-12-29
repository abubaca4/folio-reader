import { normalizeRelativePosixPath, type CloudFileEntry } from '../providers';
import { getFolioDB, type CachedDirectoryRecord, type PartialDownloadRecord } from './schema';

export function normalizeCachedDirectoryPath(rawPath: string): string {
  return normalizeRelativePosixPath(rawPath);
}

export function makeDirectoryCacheKey(accountId: string, rawPath: string): string {
  return `${accountId}::${normalizeCachedDirectoryPath(rawPath)}`;
}

export async function getCachedDirectoryListing(
  accountId: string,
  path: string
): Promise<CachedDirectoryRecord | null> {
  if (!accountId.trim()) return null;
  const db = await getFolioDB();
  const row = await db.get('dirCache', makeDirectoryCacheKey(accountId, path));
  return row ?? null;
}

export async function putCachedDirectoryListing(
  accountId: string,
  path: string,
  entries: CloudFileEntry[],
  meta?: { eTag?: string; mtime?: number }
): Promise<void> {
  if (!accountId.trim()) return;
  const normalizedPath = normalizeCachedDirectoryPath(path);
  const db = await getFolioDB();
  const record: CachedDirectoryRecord = {
    cacheKey: makeDirectoryCacheKey(accountId, normalizedPath),
    accountId,
    normalizedPath,
    entries,
    updatedAt: Date.now(),
  };
  if (meta?.eTag !== undefined) {
    record.folderEtag = meta.eTag;
  }
  if (meta?.mtime !== undefined) {
    record.folderMtime = meta.mtime;
  }
  await db.put('dirCache', record);
}

export async function listCachedDirectoriesForAccount(
  accountId: string
): Promise<CachedDirectoryRecord[]> {
  if (!accountId.trim()) return [];
  const db = await getFolioDB();
  return db.getAllFromIndex('dirCache', 'by-accountId', accountId);
}

export async function evictDirectoryCachePrefix(
  accountId: string,
  prefixPath: string
): Promise<void> {
  if (!accountId.trim()) return;
  const prefix = normalizeCachedDirectoryPath(prefixPath);
  if (!prefix) {
    await purgeAccountDirectoryCache(accountId);
    return;
  }
  const prefixLower = prefix.toLowerCase();
  const childPrefixLower = `${prefixLower}/`;
  const db = await getFolioDB();
  const tx = db.transaction('dirCache', 'readwrite');
  const index = tx.store.index('by-accountId');
  let cursor = await index.openCursor(accountId);
  while (cursor) {
    const pLower = cursor.value.normalizedPath.toLowerCase();
    if (pLower === prefixLower || pLower.startsWith(childPrefixLower)) {
      await cursor.delete();
    }
    cursor = await cursor.continue();
  }
  await tx.done;
}

export async function purgeAccountDirectoryCache(accountId: string): Promise<void> {
  if (!accountId.trim()) return;
  const db = await getFolioDB();
  const tx = db.transaction('dirCache', 'readwrite');
  const index = tx.store.index('by-accountId');
  let cursor = await index.openKeyCursor(accountId);
  while (cursor) {
    await tx.store.delete(cursor.primaryKey);
    cursor = await cursor.continue();
  }
  await tx.done;
}

export function makePartialDownloadKey(accountId: string, remotePath: string): string {
  return `${accountId}::${normalizeRelativePosixPath(remotePath)}`;
}

export function makePartialDownloadOpfsKey(accountId: string, remotePath: string): string {
  const raw = `${accountId}__${normalizeRelativePosixPath(remotePath)}`;
  const safe = raw.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 100) || 'partial';
  return `downloads/${safe}.part`;
}

export async function getPartialDownload(
  accountId: string,
  remotePath: string
): Promise<PartialDownloadRecord | undefined> {
  if (!accountId.trim()) return undefined;
  const db = await getFolioDB();
  return db.get('partialDownloads', makePartialDownloadKey(accountId, remotePath));
}

export async function putPartialDownload(record: PartialDownloadRecord): Promise<void> {
  const db = await getFolioDB();
  await db.put('partialDownloads', record);
}

export async function deletePartialDownload(key: string): Promise<void> {
  if (!key.trim()) return;
  const db = await getFolioDB();
  await db.delete('partialDownloads', key);
}

export async function listPartialDownloadsForAccount(
  accountId: string
): Promise<PartialDownloadRecord[]> {
  if (!accountId.trim()) return [];
  const db = await getFolioDB();
  return db.getAllFromIndex('partialDownloads', 'by-accountId', accountId);
}

export async function listAllPartialDownloads(): Promise<PartialDownloadRecord[]> {
  const db = await getFolioDB();
  return db.getAll('partialDownloads');
}

export async function clearAllPartialDownloads(): Promise<void> {
  const db = await getFolioDB();
  await db.clear('partialDownloads');
}
