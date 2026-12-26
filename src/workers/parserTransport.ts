import type { ParseProgress } from '@/parsers/core/contracts';
import { UnsupportedFormatError } from '@/parsers/import/unsupportedFormatError';
import type { SearchBookOptions } from '@/reader/bookSearchScan';
import type { ParserJobs, ParserRequest, WorkerOutboundMessage } from './parserProtocol';

let workerInstance: Worker | null = null;
let msgCounter = 0;

function decodeFailure({
  message,
  name,
  unsupportedFormat,
}: Extract<WorkerOutboundMessage, { type: 'error' }>) {
  if (unsupportedFormat) return new UnsupportedFormatError(unsupportedFormat);
  return name === 'AbortError' ||
    name === 'QuotaExceededError' ||
    name === 'NS_ERROR_DOM_QUOTA_REACHED'
    ? new DOMException(message, name)
    : new Error(message);
}

export function getParserWorker(): Worker | null {
  if (typeof Worker === 'undefined') {
    return null;
  }
  if (!workerInstance) {
    try {
      workerInstance = new Worker(new URL('./parser.worker.ts', import.meta.url), {
        type: 'module',
      });
    } catch {
      // Workers can be unavailable even when the constructor exists (e.g. sandboxed embeds).
      return null;
    }
  }
  return workerInstance;
}

export function dispatch<K extends keyof ParserJobs>(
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
        reject(decodeFailure(event.data));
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
