import { inferBookFormatFromFileName } from '@/parsers/core/formats';
import { parseSourceUri, stripLocalCloudCachePrefix } from '@/storage';
import { getProgressLastOpenedAt, type ProgressIndexEntry } from '@/sync/bookIdentity';
import { historyArchiveMember } from '@/sync/historySource';
import type { BookMetadata } from '@/types/book';

export interface UnifiedHistoryItem {
  copies?: UnifiedHistoryItem[];
  key: string;
  title: string;
  author?: string;
  format: string;
  fileSize?: number;
  percent: number;
  lastReadAt: number;
  isCached: boolean;
  isPinned: boolean;
  localBook?: BookMetadata;
  contentHash?: string;
  syncedContentHash?: string;
  bookId?: string;
  sourceId?: string;
  sourceUri?: string;
  archiveInnerPath?: string;
  relativePath?: string;
  fileName: string;
  providerType?: string;
}

function inferFormatFromName(fileName: string, explicitFormat?: string): string {
  const explicit = explicitFormat?.trim().toLowerCase();
  if (explicit === 'djv') return 'djvu';
  if (explicit) return explicit;
  const known = inferBookFormatFromFileName(fileName);
  if (known) return known;
  const extMatch = /\.([a-z0-9]{1,8})$/i.exec(fileName);
  if (extMatch?.[1]) return extMatch[1].toLowerCase();
  return 'file';
}

function getCloudHistoryProvider(entry: ProgressIndexEntry) {
  return entry.sourceId?.split(':')[0] ?? Object.keys(entry.providerHashes ?? {})[0] ?? 'local';
}

function getCloudHistoryPath(path: string | undefined, member: string | undefined) {
  if (!path) return undefined;
  const cleaned = stripLocalCloudCachePrefix(path);
  return member ? `${cleaned.split('::')[0]}::${member}` : cleaned;
}

function getCloudHistoryFileName(path: string | undefined, fallback: string) {
  return path?.split('/').pop()?.trim() || fallback;
}

export function getCloudRecentHistory(
  entries: ProgressIndexEntry[],
  matchedIndexEntries: ReadonlySet<ProgressIndexEntry>
): UnifiedHistoryItem[] {
  // Merge cloud-only / uncached history entries directly from progress-index.json.gz
  const cloudHistory: UnifiedHistoryItem[] = [];
  for (const idx of entries) {
    const openedAt = getProgressLastOpenedAt(idx);
    if (matchedIndexEntries.has(idx) || !openedAt) continue;
    const parsedUri = idx.sourceUri ? parseSourceUri(idx.sourceUri) : null;
    const member = historyArchiveMember(idx);
    const cleanRelPath = getCloudHistoryPath(parsedUri?.relativePath ?? idx.pathSuffix, member);
    const displayFileName = getCloudHistoryFileName(member ?? cleanRelPath, idx.fileName);
    cloudHistory.push({
      key: `cloud:${idx.bookId}${member ? `::${member}` : ''}`,
      title: idx.title || displayFileName,
      author: idx.author,
      format: inferFormatFromName(displayFileName, idx.format),
      fileSize: idx.fileSize,
      percent: Math.round(idx.p * 10) / 10,
      lastReadAt: openedAt,
      isCached: false,
      isPinned: false,
      contentHash: idx.contentHash || undefined,
      syncedContentHash: idx.contentHash || undefined,
      bookId: idx.bookId,
      sourceId: idx.sourceId,
      sourceUri: idx.sourceUri,
      archiveInnerPath: member,
      relativePath: cleanRelPath,
      fileName: displayFileName,
      providerType: parsedUri?.providerType ?? getCloudHistoryProvider(idx),
    });
  }

  return cloudHistory;
}
