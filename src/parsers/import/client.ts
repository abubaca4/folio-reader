import { getPlatform } from '@/platform';
import { CacheManager } from '@/storage/cacheManager';
import type { ZipCodepage } from '@/types/book';
import type { IngestResult, ParseProgress } from '../core/contracts';
import { runIngest } from './runIngest';
import { importStoredSource, releaseUnownedSource } from './localSource';

/**
 * Streams a local `File` or `ReadableStream` directly to OPFS (never buffering large
 * books in JS heap), then triggers the Parser Web Worker and manages LRU cache quota.
 */
export async function importBookStream(options: {
  signal?: AbortSignal;
  relativePath: string;
  fileName: string;
  stream: ReadableStream<Uint8Array>;
  totalSizeHint?: number;
  zipCodepage?: ZipCodepage;
  archiveEntryIndex?: number;
  onProgress?: (progress: ParseProgress) => void;
}): Promise<IngestResult> {
  const platform = getPlatform();
  const cache = new CacheManager(platform.fileStore);
  void cache.ensurePersistentStorage();

  const opfsKey = 'raw_local_' + crypto.randomUUID() + '_' + options.fileName;
  try {
    options.signal?.throwIfAborted();
    // A consumed stream cannot be retried. Only retry parsing the completed file.
    await platform.fileStore.writeFromStream(opfsKey, options.stream, (written) => {
      options.signal?.throwIfAborted();
      if (options.totalSizeHint && options.totalSizeHint > 0) {
        const pct = Math.min(20, Math.round((written / options.totalSizeHint) * 20));
        options.onProgress?.({ stage: 'reading', percent: pct });
      }
    });
    return await importStoredSource({ ...options, opfsKey }, () =>
      runIngest(
        {
          opfsKey,
          relativePath: options.relativePath,
          fileName: options.fileName,
          zipCodepage: options.zipCodepage,
          archiveEntryIndex: options.archiveEntryIndex,
        },
        (prog) => {
          const scaled = 20 + Math.round(prog.percent * 0.8);
          options.onProgress?.({ stage: prog.stage, percent: Math.min(100, scaled) });
        },
        true,
        options.signal
      )
    );
  } catch (error) {
    await releaseUnownedSource(opfsKey).catch(() => {});
    throw error;
  }
}

/**
 * Ingests an already-written OPFS binary file (such as a completed resumable download)
 * directly in the Parser Web Worker and applies LRU cache limits.
 */
export async function importBookFromOpfsFile(options: {
  cachedWithoutReading?: boolean;
  interactive?: boolean;
  signal?: AbortSignal;
  opfsKey: string;
  relativePath: string;
  fileName: string;
  zipCodepage?: ZipCodepage;
  archiveInnerPath?: string;
  requireExactArchiveMember?: boolean;
  archiveEntryIndex?: number;
  onProgress?: (progress: ParseProgress) => void;
  staged?: boolean;
  stageHash?: string;
  pdfPassword?: string;
  requireSavedTextEncoding?: boolean;
}): Promise<IngestResult> {
  const cache = new CacheManager(getPlatform().fileStore);
  void cache.ensurePersistentStorage();

  const ingest = () =>
    runIngest(
      {
        opfsKey: options.opfsKey,
        cachedWithoutReading: options.cachedWithoutReading,
        relativePath: options.relativePath,
        fileName: options.fileName,
        zipCodepage: options.zipCodepage,
        archiveEntryIndex: options.archiveEntryIndex,
        archiveInnerPath: options.archiveInnerPath,
        requireExactArchiveMember: options.requireExactArchiveMember,
        pdfPassword: options.pdfPassword,
        requireSavedTextEncoding: options.requireSavedTextEncoding,
        stageHash: options.stageHash,
      },
      (prog) => {
        const scaled = 20 + Math.round(prog.percent * 0.8);
        options.onProgress?.({ stage: prog.stage, percent: Math.min(100, scaled) });
      },
      options.interactive,
      options.signal
    );
  if (options.staged) return ingest();
  try {
    return await importStoredSource(options, ingest);
  } catch (error) {
    await releaseUnownedSource(options.opfsKey).catch(() => {});
    throw error;
  }
}

/**
 * Imports a specific book from an already-cached multi-book archive in OPFS.
 */
export async function importArchiveEntryFromOpfs(options: {
  cachedWithoutReading?: boolean;
  signal?: AbortSignal;
  opfsKey: string;
  relativePath: string;
  fileName: string;
  zipCodepage?: ZipCodepage;
  archiveEntryIndex: number;
  onProgress?: (progress: ParseProgress) => void;
}): Promise<IngestResult> {
  return importStoredSource(options, () =>
    runIngest(
      {
        opfsKey: options.opfsKey,
        cachedWithoutReading: options.cachedWithoutReading,
        relativePath: options.relativePath,
        fileName: options.fileName,
        zipCodepage: options.zipCodepage,
        archiveEntryIndex: options.archiveEntryIndex,
      },
      options.onProgress,
      true,
      options.signal
    )
  );
}
