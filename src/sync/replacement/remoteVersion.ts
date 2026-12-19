import type { BookMetadata } from '@/types/book';
import type { BookSourceProvider, CloudFileEntry } from '@/storage/providers';
import type { LocalFileStore } from '@/platform/types';
import { decideRefresh, hasNewerParserOutput } from '@/parsers/refresh/decision';

export async function isCachedRemoteEdition(
  book: BookMetadata | undefined,
  remote: CloudFileEntry,
  store: LocalFileStore
) {
  return Boolean(
    book?.opfsKey && !needsRemoteSourceRefresh(book, remote) && (await store.exists(book.opfsKey))
  );
}

export function needsRemoteSourceRefresh(book: BookMetadata, remote: CloudFileEntry) {
  return (
    decideRefresh(book, { sourceChanged: hasRemoteBookVersionChanged(book, remote) }) === 'source'
  );
}

export async function probeRemoteFile(provider: BookSourceProvider, path: string) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      provider.getFileMeta(path),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), 2500);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export async function findRemoteSourceRefresh(
  provider: BookSourceProvider,
  book: BookMetadata,
  entry: CloudFileEntry,
  cleanPath: string,
  probe?: boolean
) {
  if (
    hasNewerParserOutput(book) ||
    (typeof navigator !== 'undefined' && navigator.onLine === false)
  )
    return;
  const changed = needsRemoteSourceRefresh(book, entry);
  if ((!changed && !probe) || !(await provider.isAuthenticated().catch(() => false))) return;
  if (changed) return entry;
  try {
    const live = await probeRemoteFile(provider, cleanPath);
    if (live && !live.isFolder && needsRemoteSourceRefresh(book, live)) return live;
  } catch {
    // Offline/network errors keep the cached copy available.
  }
}

/**
 * Compares a locally cached book's stored remote version fingerprint against a fresh
 * cloud entry (`etag`/`rev`, `size`, and `lastModified`/`mtime`).
 */
export function hasRemoteBookVersionChanged(
  local: Pick<
    BookMetadata,
    'remoteEtag' | 'remoteRev' | 'remoteSize' | 'remoteMtime' | 'remoteLastModified'
  >,
  remote: Pick<CloudFileEntry, 'eTag' | 'size' | 'mtime'>
): boolean {
  const localTag = local.remoteEtag ?? local.remoteRev;
  const sizeChanged =
    remote.size > 0 && local.remoteSize !== undefined && local.remoteSize !== remote.size;
  if (sizeChanged) return true;
  if (localTag && remote.eTag) return localTag !== remote.eTag;
  const localTime = local.remoteMtime ?? local.remoteLastModified;
  if ((localTag ?? local.remoteSize ?? localTime) === undefined)
    return hasRemoteFingerprint(remote);
  return (
    (remote.mtime > 0 && localTime !== undefined && localTime !== remote.mtime) ||
    (localTag !== undefined && remote.eTag === '')
  );
}

function hasRemoteFingerprint(remote: Pick<CloudFileEntry, 'eTag' | 'size' | 'mtime'>) {
  return Boolean(remote.eTag || remote.size > 0 || remote.mtime > 0);
}
