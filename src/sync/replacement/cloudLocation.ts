import { getBookMetadata, listBooks } from '@/storage';
import {
  type BookSourceProvider,
  cloudThumbnailSourceId,
  formatSourceUri,
  matchesCloudAccount,
  parseSourceUri,
  stripLocalCloudCachePrefix,
} from '@/storage/providers';
import { getPlatform } from '@/platform';
import type { LocalFileStore } from '@/platform/types';
import { DjvuOutlineReplacementError } from '@/storage/replacement/commit';
import type { BookMetadata } from '@/types/book';
import { computePathHash } from '@/utils/pathHash';
import { getCloudFileCacheSourceId } from '../resumableDownload';
import { readCachedEdition } from './openedEdition';

export async function readDownloadFallback(
  error: unknown,
  options: {
    pathHash: string;
    downloaded: boolean;
    sourceProvider: BookSourceProvider;
    validateSource: () => boolean;
    signal?: AbortSignal;
    fileStore: LocalFileStore;
  }
) {
  const { pathHash, downloaded, sourceProvider, validateSource, signal, fileStore } = options;
  if (
    (downloaded && !(error instanceof DjvuOutlineReplacementError)) ||
    signal?.aborted ||
    (error instanceof DOMException && error.name === 'AbortError')
  )
    throw error;
  const metadata = await getBookMetadata(pathHash);
  if (!metadata?.opfsKey || !(await fileStore.exists(metadata.opfsKey))) throw error;
  const cached = await readCachedEdition(pathHash, metadata);
  if (
    !cached ||
    signal?.aborted ||
    !validateSource() ||
    !matchesCachedBook(sourceProvider, cached.metadata)
  )
    throw error;
  return { fallback: cached };
}

function buildCloudRelativePath(sourceId: string, remotePath: string): string {
  const cleanRemote = remotePath.replace(/^\/+/, '');
  return `cloud/${sourceId}/${cleanRemote}`;
}

export function matchesCloudCachedAccount(
  provider: BookSourceProvider,
  sourceUri?: string
): boolean {
  if (!provider.getAccountLabel) {
    const saved = sourceUri ? parseSourceUri(sourceUri) : null;
    return !sourceUri || (saved?.providerType === provider.providerType && !saved.accountLabel);
  }
  return matchesCloudAccount(provider, sourceUri);
}

export function matchesCachedBook(provider: BookSourceProvider, book: BookMetadata) {
  return (
    matchesCloudCachedAccount(provider, book.sourceUri) ||
    (Boolean(provider.getAccountLabel) &&
      !provider.getAccountLabel?.() &&
      book.relativePath.startsWith(`cloud/${getCloudFileCacheSourceId(provider)}/`))
  );
}

export function mayMatchCloudBookByPath(
  provider: BookSourceProvider,
  book: { sourceId?: string; sourceUri?: string }
): boolean {
  const savedType =
    (book.sourceUri && parseSourceUri(book.sourceUri)?.providerType) ||
    book.sourceId?.split(':')[0];
  return (
    (savedType !== provider.providerType && book.sourceId !== provider.sourceId) ||
    matchesCloudCachedAccount(provider, book.sourceUri)
  );
}

export async function getCloudBookCacheLocation(
  provider: BookSourceProvider,
  remotePath: string,
  archiveInnerPath?: string,
  preferredMember?: BookMetadata
) {
  const preferred = await findPreferredMember(
    provider,
    remotePath,
    archiveInnerPath,
    preferredMember
  );
  if (preferred) return existingCloudBookLocation(preferred);
  const targetPath = archiveInnerPath ? `${remotePath}::${archiveInnerPath}` : remotePath;
  const cacheSourceId = getCloudFileCacheSourceId(provider);
  const localRelPath = buildCloudRelativePath(cacheSourceId, targetPath);
  const expectedPathHash = await computePathHash(localRelPath);
  const existing = await getBookMetadata(expectedPathHash);
  if (
    (existing &&
      matchesRequestedMember(existing, archiveInnerPath) &&
      matchesCachedBook(provider, existing)) ||
    (!existing && cacheSourceId === provider.sourceId && !/\.zip$/i.test(remotePath))
  ) {
    return { localRelPath, expectedPathHash, existingMeta: existing };
  }

  const legacy = await findLegacyBook(provider, targetPath, archiveInnerPath);
  if (legacy) return existingCloudBookLocation(legacy);
  const cleanOuter = stripLocalCloudCachePrefix(remotePath);
  if (/\.zip$/i.test(cleanOuter) && !cleanOuter.includes('::')) {
    const member = await findCachedArchiveMember(provider, cleanOuter, archiveInnerPath);
    if (member) return existingCloudBookLocation(member);
  }
  if (archiveInnerPath && existing) {
    return {
      localRelPath,
      expectedPathHash: await availableMemberHash(localRelPath),
      existingMeta: undefined,
    };
  }
  return { localRelPath, expectedPathHash, existingMeta: undefined };
}

async function findLegacyBook(
  provider: BookSourceProvider,
  targetPath: string,
  innerPath?: string
) {
  const relativePath = buildCloudRelativePath(provider.sourceId, targetPath);
  const book = await getBookMetadata(await computePathHash(relativePath));
  if (
    book &&
    matchesRequestedMember(book, innerPath) &&
    matchesCloudCachedAccount(provider, book.sourceUri)
  )
    return book;
}

async function availableMemberHash(relativePath: string) {
  // A single-member rename keeps its established key and reading state.
  for (let slot = 1; ; slot++) {
    const pathHash = await computePathHash(`cloud-archive-member/${slot}/${relativePath}`);
    if (!(await getBookMetadata(pathHash))) return pathHash;
  }
}

async function findPreferredMember(
  provider: BookSourceProvider,
  outerPath: string,
  innerPath?: string,
  preferred?: BookMetadata
) {
  if (!preferred?.archiveInnerPath) return;
  const current = await getBookMetadata(preferred.pathHash);
  if (
    current?.archiveInnerPath &&
    matchesRequestedMember(current, innerPath) &&
    stripLocalCloudCachePrefix(current.relativePath).startsWith(`${outerPath}::`) &&
    matchesCachedBook(provider, current)
  )
    return current;
}

function matchesRequestedMember(book: BookMetadata, innerPath?: string) {
  return !innerPath || book.archiveInnerPath === innerPath;
}

export async function listCachedArchiveMembers(provider: BookSourceProvider, outerPath: string) {
  return (await listBooks().catch(() => [])).filter(
    (book) =>
      book.archiveInnerPath &&
      stripLocalCloudCachePrefix(book.relativePath).startsWith(`${outerPath}::`) &&
      (provider.getAccountLabel || book.sourceId === provider.sourceId) &&
      (book.sourceId?.split(':')[0] === provider.providerType ||
        parseSourceUri(book.sourceUri ?? '')?.providerType === provider.providerType) &&
      matchesCachedBook(provider, book)
  );
}

async function findCachedArchiveMember(
  provider: BookSourceProvider,
  outerPath: string,
  innerPath?: string
) {
  // Recover an account-compatible legacy member even when its path hash differs.
  const candidates = (await listCachedArchiveMembers(provider, outerPath)).filter((book) =>
    matchesRequestedMember(book, innerPath)
  );
  if (candidates.length !== 1) return;
  const member = candidates[0]!;
  if (innerPath || (await isOnlyArchiveMember(member))) return member;
}

async function isOnlyArchiveMember(member: BookMetadata) {
  if (!member.opfsKey) return false;
  const blob = await getPlatform()
    .fileStore.getFile(member.opfsKey)
    .catch(() => null);
  if (!blob) return false;
  const { inspectZipArchive } = await import('@/parsers/archive/zipArchive');
  const entries = await inspectZipArchive(blob, member.zipCodepage ?? 'auto').catch(() => []);
  return entries.length === 1 && entries[0]?.decodedPath === member.archiveInnerPath;
}

function existingCloudBookLocation(existingMeta: BookMetadata) {
  return {
    localRelPath: existingMeta.relativePath,
    expectedPathHash: existingMeta.pathHash,
    existingMeta,
  };
}

export function resolveSourceUri(provider: BookSourceProvider, remotePath: string): string {
  const accountLabel = provider.getAccountLabel?.();
  return formatSourceUri({
    accountLabel,
    providerType: provider.providerType,
    relativePath: remotePath,
  });
}

export function buildCloudSourcePathKey(
  source: string | BookSourceProvider,
  remotePath: string
): string {
  const clean = stripLocalCloudCachePrefix(remotePath).replace(/^\/+/, '').toLowerCase();
  if (typeof source === 'string') return `${source}:${clean}`;
  const accountLabel = source.getAccountLabel?.();
  const sourceId = accountLabel
    ? cloudThumbnailSourceId(source.sourceId, source.providerType, accountLabel)
    : getCloudFileCacheSourceId(source);
  return `${sourceId}:${clean}`;
}
