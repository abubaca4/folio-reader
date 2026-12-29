import type { LanguagePreference } from '@/i18n';
import type { HeavyComputeAdapter } from '@/platform/types';
import { CloudStorageError } from '@/storage/errors';
import type { SyncProvider } from '@/storage/providers';
import type { SyncedReaderSettings } from '@/types/reader';
import type { ProgressIndexEntry } from '../bookIdentity';

export type DeletionTombstones = Record<string, number>;

export interface RemoteProgressIndexFile {
  entries: ProgressIndexEntry[];
  tombstones?: DeletionTombstones;
}

export interface RemoteSettingsFile {
  updatedAt: number;
  settings: SyncedReaderSettings;
  language?: LanguagePreference;
}

export async function encodeJsonGzip(
  value: unknown,
  compute: HeavyComputeAdapter
): Promise<Uint8Array> {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  return compute.gzipCompress(bytes);
}

export async function decodeJsonGzip<T>(raw: Uint8Array, compute: HeavyComputeAdapter): Promise<T> {
  const decompressed = await compute.gzipDecompress(raw);
  const text = new TextDecoder().decode(decompressed);
  return JSON.parse(text) as T;
}

export function encodeJsonUtf8(value: unknown): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(value));
}

export function decodeJsonUtf8<T>(raw: Uint8Array): T {
  return JSON.parse(new TextDecoder().decode(raw)) as T;
}

export function supportsVersionedWrites(provider: SyncProvider): boolean {
  if (Boolean(provider.readVersionedSyncFile) !== Boolean(provider.writeVersionedSyncFile)) {
    throw new CloudStorageError({
      code: 'CONFLICT',
      providerType: provider.providerType,
      message: 'Incomplete conditional write support',
    });
  }
  return Boolean(provider.writeVersionedSyncFile);
}

export const PROGRESS_INDEX_PATH = 'progress-index.json.gz';
export const SYNC_SETTINGS_PATH = 'settings.json';
