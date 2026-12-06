import { getPlatform } from '@/platform';
import { CacheManager } from '@/storage/cacheManager';
import { loadDeviceSettings } from '@/storage/settingsStore';
import type { BookMetadata, ZipCodepage } from '@/types/book';
import { computePathHash } from '@/utils/pathHash';
import type { WorkerInboundMessage, WorkerOutboundMessage } from '@/workers/parser.worker';
import { type IngestResult, PARSER_VERSION, type ParseProgress } from './registry';

let workerInstance: Worker | null = null;
let msgCounter = 0;

function getParserWorker(): Worker | null {
  if (typeof Worker === 'undefined') {
    return null;
  }
  if (!workerInstance) {
    workerInstance = new Worker(new URL('../workers/parser.worker.ts', import.meta.url), {
      type: 'module',
    });
  }
  return workerInstance;
}

function runWorkerIngest(
  payload: WorkerInboundMessage['payload'],
  onProgress?: (progress: ParseProgress) => void
): Promise<IngestResult> {
  const worker = getParserWorker();
  if (!worker) {
    return import('./ingestService').then(({ ingestFromOpfs }) =>
      ingestFromOpfs({ ...payload, onProgress })
    );
  }

  return new Promise<IngestResult>((resolve, reject) => {
    const id = `job-${++msgCounter}`;
    const handleMessage = (event: MessageEvent<WorkerOutboundMessage>) => {
      if (event.data.id !== id) return;
      if (event.data.type === 'progress') {
        onProgress?.(event.data.progress);
      } else if (event.data.type === 'result') {
        cleanup();
        resolve(event.data.result);
      } else if (event.data.type === 'error') {
        cleanup();
        reject(new Error(event.data.message));
      }
    };
    const handleError = (err: ErrorEvent) => {
      cleanup();
      reject(new Error(err.message || 'Parser worker failed'));
    };
    const cleanup = () => {
      worker.removeEventListener('message', handleMessage);
      worker.removeEventListener('error', handleError);
    };

    worker.addEventListener('message', handleMessage);
    worker.addEventListener('error', handleError);
    const outbound: WorkerInboundMessage = { id, payload };
    worker.postMessage(outbound);
  });
}

/**
 * Streams a local `File` or `ReadableStream` directly to OPFS (never buffering large
 * books in JS heap), then triggers the Parser Web Worker and manages LRU cache quota.
 */
export async function importBookStream(options: {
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

  const baseHash = await computePathHash(options.relativePath);
  const opfsKey = `raw_${baseHash}_${options.fileName}`;

  await cache.runWithQuotaRecovery(async () => {
    await platform.fileStore.writeFromStream(opfsKey, options.stream, (written) => {
      if (options.totalSizeHint && options.totalSizeHint > 0) {
        const pct = Math.min(20, Math.round((written / options.totalSizeHint) * 20));
        options.onProgress?.({ stage: 'reading', percent: pct });
      }
    });
  });

  const result = await cache.runWithQuotaRecovery(() =>
    runWorkerIngest(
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
      }
    )
  );

  if (result.kind === 'book') {
    await cache.enforceSoftLimit(loadDeviceSettings().cacheLimitPreset, result.metadata.pathHash);
  }
  return result;
}

/**
 * Ingests an already-written OPFS binary file (such as a completed resumable download)
 * directly in the Parser Web Worker and applies LRU cache limits.
 */
export async function importBookFromOpfsFile(options: {
  opfsKey: string;
  relativePath: string;
  fileName: string;
  zipCodepage?: ZipCodepage;
  archiveEntryIndex?: number;
  onProgress?: (progress: ParseProgress) => void;
}): Promise<IngestResult> {
  const cache = new CacheManager(getPlatform().fileStore);
  void cache.ensurePersistentStorage();

  const result = await cache.runWithQuotaRecovery(() =>
    runWorkerIngest(
      {
        opfsKey: options.opfsKey,
        relativePath: options.relativePath,
        fileName: options.fileName,
        zipCodepage: options.zipCodepage,
        archiveEntryIndex: options.archiveEntryIndex,
      },
      (prog) => {
        const scaled = 20 + Math.round(prog.percent * 0.8);
        options.onProgress?.({ stage: prog.stage, percent: Math.min(100, scaled) });
      }
    )
  );

  if (result.kind === 'book') {
    await cache.enforceSoftLimit(loadDeviceSettings().cacheLimitPreset, result.metadata.pathHash);
  }
  return result;
}

/**
 * Imports a specific book from an already-cached multi-book archive in OPFS.
 */
export async function importArchiveEntryFromOpfs(options: {
  opfsKey: string;
  relativePath: string;
  fileName: string;
  zipCodepage?: ZipCodepage;
  archiveEntryIndex: number;
  onProgress?: (progress: ParseProgress) => void;
}): Promise<IngestResult> {
  const cache = new CacheManager(getPlatform().fileStore);
  const result = await cache.runWithQuotaRecovery(() =>
    runWorkerIngest(
      {
        opfsKey: options.opfsKey,
        relativePath: options.relativePath,
        fileName: options.fileName,
        zipCodepage: options.zipCodepage,
        archiveEntryIndex: options.archiveEntryIndex,
      },
      options.onProgress
    )
  );
  if (result.kind === 'book') {
    await cache.enforceSoftLimit(loadDeviceSettings().cacheLimitPreset, result.metadata.pathHash);
  }
  return result;
}

/**
 * Re-parses a cached book inside the Parser Web Worker when `cached.parserVersion !== PARSER_VERSION`
 * and its raw source file is still present in OPFS. Preserves `states` (ReadingAnchor & bookmarks)
 * and existing pinning/sync metadata.
 */
export async function ensureLatestParserVersion(
  meta: BookMetadata,
  onProgress?: (progress: ParseProgress) => void
): Promise<BookMetadata> {
  if (meta.parserVersion === PARSER_VERSION || !meta.opfsKey) {
    return meta;
  }

  const platform = getPlatform();
  const hasRaw = await platform.fileStore.exists(meta.opfsKey);
  if (!hasRaw) {
    return meta;
  }

  const archiveBasePath =
    meta.archiveInnerPath && meta.relativePath.includes('::')
      ? meta.relativePath.slice(0, meta.relativePath.indexOf('::'))
      : meta.relativePath;
  const fileName = meta.archiveInnerPath
    ? archiveBasePath.split('/').pop() || meta.opfsKey
    : meta.fileName;

  const result = await runWorkerIngest(
    {
      opfsKey: meta.opfsKey,
      relativePath: archiveBasePath,
      fileName,
      zipCodepage: meta.zipCodepage,
      archiveInnerPath: meta.archiveInnerPath,
    },
    onProgress
  );

  return result.kind === 'book' ? result.metadata : meta;
}
