import { parserPrompts } from './core/prompts';
import { usesDedicatedWorker } from './core/formats';
import { getPlatform } from '@/platform';
import { CacheManager } from '@/storage/cacheManager';
import { loadDeviceSettings } from '@/storage/settingsStore';
import { getPersistedProgressIndex } from '@/storage/db';
import { findProgressTextEncoding } from '@/sync/bookIdentity';
import { getCloudSyncEngine } from '@/sync/currentEngine';
import { upsertLocalProgressIndexForBook } from '@/sync/localHistory';
import type { BookMetadata, BookStateRecord, ReadingAnchor, ZipCodepage } from '@/types/book';
import { computePathHash } from '@/utils/pathHash';
import type { SearchBookOptions } from '@/reader/bookSearchScan';
import type { ParserJobs, ParserRequest, WorkerOutboundMessage } from '@/workers/parser.worker';
import { recallPdfPassword } from './pdfPassword';
import { serveHeaderPages, type HeaderPageReader } from './catalogHeaderPort';
import type { HeaderInfo } from './catalogHeaderCore';
import { epubChapterRequest } from './epubChapterRequest';
import { type IngestResult, PARSER_VERSION, type ParseProgress } from './registry';

let workerInstance: Worker | null = null;
let msgCounter = 0;

function getParserWorker(): Worker | null {
  if (typeof Worker === 'undefined') {
    return null;
  }
  if (!workerInstance) {
    try {
      workerInstance = new Worker(new URL('../workers/parser.worker.ts', import.meta.url), {
        type: 'module',
      });
    } catch {
      // Workers can be unavailable even when the constructor exists (e.g. sandboxed embeds).
      return null;
    }
  }
  return workerInstance;
}

function dispatch<K extends keyof ParserJobs>(
  worker: Worker,
  type: K,
  payload: ParserJobs[K]['payload'],
  {
    onProgress,
    onSearchProgress,
    signal,
    transfer,
  }: {
    transfer?: Transferable[];
    onProgress?: (progress: ParseProgress) => void;
    onSearchProgress?: SearchBookOptions['onProgress'];
    signal?: AbortSignal;
  } = {}
): Promise<ParserJobs[K]['result']> {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const id = `job-${++msgCounter}`;
    const cancel = () =>
      worker.postMessage({ id, type: type === 'ingest' ? 'cancel-ingest' : 'cancel-search' });
    const handleMessage = (event: MessageEvent<WorkerOutboundMessage<K>>) => {
      if (event.data.id !== id) return;
      if (event.data.type === 'progress') {
        if (!signal?.aborted) onProgress?.(event.data.progress);
      } else if (event.data.type === 'search-progress') {
        if (!signal?.aborted) onSearchProgress?.(event.data.done, event.data.total);
      } else if (event.data.type === 'result') {
        cleanup();
        resolve(event.data.result);
      } else if (event.data.type === 'error') {
        cleanup();
        const { message, name } = event.data;
        reject(
          name === 'AbortError' ||
            name === 'QuotaExceededError' ||
            name === 'NS_ERROR_DOM_QUOTA_REACHED'
            ? new DOMException(message, name)
            : new Error(message)
        );
      }
    };
    const handleError = (err: ErrorEvent) => {
      cleanup();
      if (workerInstance === worker) {
        workerInstance = null;
        worker.terminate();
      }
      reject(new Error(err.message || 'Parser worker failed'));
    };
    const cleanup = () => {
      worker.removeEventListener('message', handleMessage);
      worker.removeEventListener('error', handleError);
      signal?.removeEventListener('abort', cancel);
    };

    worker.addEventListener('message', handleMessage);
    worker.addEventListener('error', handleError);
    signal?.addEventListener('abort', cancel, { once: true });
    const outbound: ParserRequest<K> = { id, type, payload };
    try {
      worker.postMessage(outbound, transfer ?? []);
    } catch (error) {
      cleanup();
      reject(error);
    }
  });
}

function ownsPromptSource(payload: ParserJobs['ingest']['payload']) {
  return (
    !payload.stageHash &&
    !payload.encodingAction &&
    payload.archiveEntryIndex === undefined &&
    !payload.archiveInnerPath
  );
}

async function runWorkerIngest(
  payload: ParserJobs['ingest']['payload'],
  onProgress?: (progress: ParseProgress) => void,
  interactive = false,
  signal?: AbortSignal
) {
  // PDF and DjVu have dedicated workers.
  const worker = usesDedicatedWorker(payload.fileName) ? null : getParserWorker();
  const channel =
    interactive && /\.(txt|zip)$/i.test(payload.fileName) ? new MessageChannel() : null;
  // Encrypted PDFs prompt from inside ingest only when PDF.js requires a password.
  const passwordChannel = createPasswordChannel(payload.fileName, interactive);
  if (payload.pdfPassword === undefined && /\.pdf$/i.test(payload.fileName)) {
    payload.pdfPassword = recallPdfPassword(await computePathHash(payload.relativePath));
  }
  let promptError: unknown;
  if (channel) {
    // Bootstrap an empty device's index before the worker looks for a choice.
    // Reading an existing index is local, including when the app is offline.
    if (!payload.encodingAction)
      await getCloudSyncEngine()
        ?.getCachedOrLoadProgressIndex()
        .catch(() => {});
    payload.encodingPort = channel.port2;
    channel.port1.onmessage = async ({ data }) => {
      try {
        channel.port1.postMessage(await parserPrompts().text(data, signal));
      } catch (error) {
        promptError = error;
        channel.port1.postMessage(null);
      }
    };
  }
  if (passwordChannel) {
    payload.pdfPasswordPort = passwordChannel.port2;
    passwordChannel.port1.onmessage = async ({ data }) => {
      try {
        const password = await parserPrompts().pdf(data, signal);
        passwordChannel.port1.postMessage(password);
      } catch (error) {
        promptError = error;
        passwordChannel.port1.postMessage(null);
      }
    };
  }
  try {
    const transfer = channel ? [channel.port2] : [];
    const cancellation = payload.stageHash ? signal : undefined;
    if (worker)
      return await dispatch(worker, 'ingest', payload, {
        onProgress,
        transfer,
        signal: cancellation,
      });
    const { ingestFromOpfs } = await import('./ingestService');
    return await ingestFromOpfs({ ...payload, onProgress, signal: cancellation });
  } catch (error) {
    if (promptError && ownsPromptSource(payload)) {
      await getPlatform()
        .fileStore.deleteFile(payload.opfsKey)
        .catch(() => {});
    }
    throw promptError ?? error;
  } finally {
    channel?.port1.close();
    channel?.port2.close();
    passwordChannel?.port1.close();
    passwordChannel?.port2.close();
  }
}

export function runWorkerChapter(book: BookMetadata, chapterIndex: number) {
  const worker = getParserWorker();
  if (worker) return dispatch(worker, 'chapter', epubChapterRequest(book, chapterIndex));
  return import('./epubParser').then(({ loadEpubChapter }) => loadEpubChapter(book, chapterIndex));
}

export function translateTextState(
  book: BookMetadata,
  state: BookStateRecord
): Promise<BookStateRecord> | undefined {
  if (book.format !== 'txt' || !book.textEncoding) return;
  const differs = (anchor?: ReadingAnchor) =>
    anchor?.textEncoding && anchor.textEncoding !== book.textEncoding;
  if (!differs(state.anchor) && !state.bookmarks?.some((mark) => differs(mark.anchor))) return;
  const worker = getParserWorker();
  if (worker) return dispatch(worker, 'translateAnchors', { book, state });
  return import('./textEncodingAnchors').then(({ translateSyncedAnchors }) =>
    translateSyncedAnchors(book, structuredClone(state), getPlatform().fileStore)
  );
}

export function runWorkerCover(file: File, zipCodepage: ZipCodepage = 'auto') {
  const worker = getParserWorker();
  if (worker) return dispatch(worker, 'cover', { file, fileName: file.name, zipCodepage });
  return import('./coverExtractionCore').then(({ extractCoverBlob }) =>
    extractCoverBlob(file, file.name, zipCodepage)
  );
}

export async function runWorkerCatalogHeader(info: HeaderInfo, source: Blob | HeaderPageReader) {
  const worker = getParserWorker();
  if (!worker) {
    const { parseCatalogHeader } = await import('./catalogHeaderCore');
    return parseCatalogHeader(info, source);
  }
  if (typeof source !== 'function') return dispatch(worker, 'catalog', { info, blob: source });
  const { port1, port2 } = new MessageChannel();
  let providerError: unknown;
  serveHeaderPages(port1, source, (error) => {
    providerError = error;
  });
  try {
    return await dispatch(worker, 'catalog', { info, port: port2 }, { transfer: [port2] });
  } catch (error) {
    throw providerError ?? error;
  } finally {
    port1.close();
    port2.close();
  }
}

export function runWorkerSearch(options: SearchBookOptions) {
  const { signal, onProgress, ...payload } = options;
  const worker = getParserWorker();
  if (worker) return dispatch(worker, 'search', payload, { onSearchProgress: onProgress, signal });
  return import('@/reader/bookSearchScan').then(({ scanBook }) => scanBook(options));
}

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

  const baseHash = await computePathHash(options.relativePath);
  let opfsKey = `raw_${baseHash}_${options.fileName}`;
  // Keep the previous bytes intact until the user accepts the encoding.
  if (/\.(txt|zip)$/i.test(options.fileName) && (await platform.fileStore.exists(opfsKey))) {
    opfsKey = `raw_${baseHash}_${Date.now()}_${options.fileName}`;
  }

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
      },
      true,
      options.signal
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
  cachedWithoutReading?: boolean;
  interactive?: boolean;
  signal?: AbortSignal;
  opfsKey: string;
  relativePath: string;
  fileName: string;
  zipCodepage?: ZipCodepage;
  archiveInnerPath?: string;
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
    runWorkerIngest(
      {
        opfsKey: options.opfsKey,
        cachedWithoutReading: options.cachedWithoutReading,
        relativePath: options.relativePath,
        fileName: options.fileName,
        zipCodepage: options.zipCodepage,
        archiveEntryIndex: options.archiveEntryIndex,
        archiveInnerPath: options.archiveInnerPath,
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
  const result = await cache.runWithQuotaRecovery(ingest);

  if (result.kind === 'book') {
    await cache.enforceSoftLimit(loadDeviceSettings().cacheLimitPreset, result.metadata.pathHash);
  }
  return result;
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
  const cache = new CacheManager(getPlatform().fileStore);
  const result = await cache.runWithQuotaRecovery(() =>
    runWorkerIngest(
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
  if (result.kind === 'book') {
    await cache.enforceSoftLimit(loadDeviceSettings().cacheLimitPreset, result.metadata.pathHash);
  }
  return result;
}

/**
 * Refresh format-specific metadata and reparse stale parser or text decoder output.
 */
export async function ensureLatestParserVersion(
  meta: BookMetadata,
  onProgress?: (progress: ParseProgress) => void
): Promise<BookMetadata> {
  if (meta.parserVersion === PARSER_VERSION) {
    if (meta.format === 'djvu' && !meta.djvuOutlineChecked) {
      return import('./djvuParser')
        .then(({ refreshCachedDjvuOutline }) => refreshCachedDjvuOutline(meta))
        .catch(() => meta);
    }
    if (meta.format !== 'txt') return meta;
    const choice = findProgressTextEncoding(
      await getPersistedProgressIndex(),
      meta.contentHash,
      meta.textEncodingFingerprint
    );
    if (
      meta.textEncodingUpdatedAt !== undefined &&
      (!choice || choice.textEncodingUpdatedAt <= meta.textEncodingUpdatedAt)
    )
      return meta;
  }
  return reparseCachedBook(meta, false, onProgress);
}

export function needsParserRefresh(meta: BookMetadata): boolean {
  return (
    meta.parserVersion !== PARSER_VERSION ||
    meta.format === 'txt' ||
    (meta.format === 'djvu' && !meta.djvuOutlineChecked)
  );
}

export async function editTextEncoding(meta: BookMetadata, signal?: AbortSignal) {
  const updated = await reparseCachedBook(meta, true, undefined, signal);
  await upsertLocalProgressIndexForBook(updated.pathHash);
  const engine = getCloudSyncEngine();
  if (engine) {
    await engine.markProgressIndexDirty();
    void engine.flushIfDirty().catch(() => {});
  }
  return updated;
}

async function reparseCachedBook(
  meta: BookMetadata,
  edit: boolean,
  onProgress?: (progress: ParseProgress) => void,
  signal?: AbortSignal
): Promise<BookMetadata> {
  if (!meta.opfsKey || !(await getPlatform().fileStore.exists(meta.opfsKey))) {
    if (edit) throw new Error('Source no longer cached');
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
      encodingAction: meta.format === 'txt' ? (edit ? 'edit' : 'refresh') : undefined,
    },
    onProgress,
    edit,
    signal
  );

  return result.kind === 'book' ? result.metadata : meta;
}

function createPasswordChannel(fileName: string, interactive: boolean) {
  return interactive && /\.pdf$/i.test(fileName) ? new MessageChannel() : null;
}
