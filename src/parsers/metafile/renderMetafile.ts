import type { ParseJob } from '../core/abstractBookParser';
import { MAX_METAFILE_BYTES, MAX_SVG_BYTES } from './metafileLimits';

const MAX_IMAGES = 48;
const MAX_INPUT_BYTES = 16 * 1024 * 1024;
const MAX_OUTPUT_BYTES = 12 * 1024 * 1024;
const MAX_RENDER_TIME_MS = 15_000;
const RENDER_TIMEOUT_MS = 3000;

export interface MetafileSource {
  type: string;
  size: number;
  read(): Promise<Blob | undefined>;
}

class MetafileWorker {
  private worker?: Worker;
  private finish?: (svg?: Blob) => void;
  private pending = Promise.resolve();
  private closed = false;
  private images = 0;
  private inputBytes = 0;
  private outputBytes = 0;
  private remainingMs = MAX_RENDER_TIME_MS;

  constructor(private readonly job: ParseJob) {
    job.defer(() => this.close());
  }

  render(source: Blob | MetafileSource): Promise<Blob | undefined> {
    if (this.closed || this.images >= MAX_IMAGES || this.inputBytes + source.size > MAX_INPUT_BYTES)
      return Promise.resolve(undefined);
    this.images++;
    this.inputBytes += source.size;
    const render = this.pending.then(() => this.renderNext(source));
    this.pending = render.then(() => undefined);
    return render;
  }

  private async renderNext(source: Blob | MetafileSource): Promise<Blob | undefined> {
    if (this.closed || this.job.signal?.aborted || this.outputBytes >= MAX_OUTPUT_BYTES) return;
    const blob = await readSource(source);
    if (!blob || this.closed || this.job.signal?.aborted) return;
    const start = performance.now();
    try {
      const worker = (this.worker ??= new Worker(new URL('./metafile.worker.ts', import.meta.url), {
        type: 'module',
      }));
      const svg = await this.request(worker, blob);
      if (!svg || this.outputBytes + svg.size > MAX_OUTPUT_BYTES) return;
      this.outputBytes += svg.size;
      return svg;
    } catch {
      this.close();
      return undefined;
    } finally {
      this.remainingMs -= performance.now() - start;
      if (this.remainingMs <= 0) this.close();
    }
  }

  private request(worker: Worker, blob: Blob): Promise<Blob | undefined> {
    const { signal } = this.job;
    return new Promise((resolve) => {
      const close = () => this.close();
      const timeout = setTimeout(close, Math.min(this.remainingMs, RENDER_TIMEOUT_MS));
      this.finish = (svg) => {
        clearTimeout(timeout);
        signal?.removeEventListener('abort', close);
        worker.onmessage = null;
        worker.onerror = null;
        worker.onmessageerror = null;
        this.finish = undefined;
        resolve(svg);
      };
      signal?.addEventListener('abort', close, { once: true });
      worker.onmessage = ({ data }: MessageEvent<Blob | undefined>) =>
        this.finish?.(validResponse(data));
      worker.onerror = (error) => {
        error.preventDefault();
        close();
      };
      worker.onmessageerror = close;
      try {
        worker.postMessage(blob);
      } catch {
        close();
      }
    });
  }

  private close() {
    if (this.closed) return;
    this.closed = true;
    this.finish?.();
    this.worker?.terminate();
    this.worker = undefined;
  }
}

function validResponse(blob: unknown) {
  if (
    blob instanceof Blob &&
    blob.type === 'image/svg+xml' &&
    blob.size > 0 &&
    blob.size <= MAX_SVG_BYTES
  )
    return blob;
}

async function readSource(source: Blob | MetafileSource) {
  if (source instanceof Blob) return source;
  try {
    const blob = await source.read();
    if (blob?.type === source.type && blob.size > 0 && blob.size <= source.size) return blob;
  } catch {
    return undefined;
  }
}

const workers = new WeakMap<ParseJob, MetafileWorker>();

export async function renderMetafile(
  job: ParseJob,
  source: Blob | MetafileSource
): Promise<Blob | undefined> {
  if (
    (source.type !== 'image/wmf' && source.type !== 'image/emf') ||
    !Number.isSafeInteger(source.size) ||
    source.size <= 0 ||
    source.size > MAX_METAFILE_BYTES ||
    typeof Worker === 'undefined' ||
    job.signal?.aborted
  )
    return;
  let client = workers.get(job);
  if (!client) {
    client = new MetafileWorker(job);
    workers.set(job, client);
  }
  return client.render(source);
}
