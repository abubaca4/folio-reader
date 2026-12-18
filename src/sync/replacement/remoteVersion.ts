import type { BookMetadata } from '@/types/book';
import type { CloudFileEntry } from '@/storage/providers';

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
