import { type UnifiedHistoryItem } from '@/components/library/recentHistory';
import { getConnectionStore, parseSourceUri, resolveCloudHistorySource } from '@/storage';
import type { BookSourceProvider } from '@/storage/providers';

export function isLocalOriginItem(
  item: Pick<UnifiedHistoryItem, 'providerType' | 'sourceId' | 'sourceUri'>
): boolean {
  if (item.sourceId) return false;
  if (item.providerType) return item.providerType === 'local';
  if (item.sourceUri) {
    const parsed = parseSourceUri(item.sourceUri);
    return parsed ? parsed.providerType === 'local' : false;
  }
  return true;
}

export async function resolveProviderForCloudItem(
  item: Pick<UnifiedHistoryItem, 'sourceId' | 'sourceUri'>
) {
  const uri = item.sourceUri ? parseSourceUri(item.sourceUri) : null;
  const match = resolveCloudHistorySource(
    getConnectionStore().getBookSourceProviders(),
    item.sourceId,
    uri
  );
  return match && (await match.isAuthenticated().catch(() => false)) ? match : null;
}

export async function getConnectedCloudBookSources(): Promise<BookSourceProvider[]> {
  const candidates = getConnectionStore().getBookSourceProviders();
  const authed: BookSourceProvider[] = [];
  for (const p of candidates) {
    if (await p.isAuthenticated().catch(() => false)) {
      authed.push(p);
    }
  }
  return authed;
}
