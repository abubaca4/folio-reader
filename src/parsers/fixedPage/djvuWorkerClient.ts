import type { DjvuAction, DjvuRequest, DjvuResponse, DjvuWorkerData } from '@/workers/djvuProtocol';
export class DjvuWorkerClient {
  private readonly worker = new Worker(new URL('../../workers/djvu.worker.ts', import.meta.url), {
    type: 'module',
  });
  private readonly pending = new Map<number, (response: DjvuResponse) => void>();
  private id = 0;
  private closed = false;

  constructor() {
    this.worker.onmessage = ({ data }: MessageEvent<DjvuResponse>) =>
      this.pending.get(data.id)?.(data);
    this.worker.onerror = (event) => this.destroy(event.message || 'DjVu worker failed');
    this.worker.onmessageerror = () => this.destroy('DjVu worker response could not be read');
  }

  request<T extends DjvuWorkerData>(action: DjvuAction, signal?: AbortSignal): Promise<T> {
    if (this.closed) return Promise.reject(new Error('DjVu document is closed'));
    if (signal?.aborted) return Promise.reject(signal.reason);
    const id = ++this.id;
    return new Promise<T>((resolve, reject) => {
      const finish = () => {
        this.pending.delete(id);
        signal?.removeEventListener('abort', abort);
      };
      const abort = () => {
        finish();
        reject(signal?.reason);
        try {
          this.worker.postMessage({ id, type: 'cancel', requestId: id } satisfies DjvuRequest);
        } catch {
          // The request was already rejected, even if the worker is gone.
        }
      };
      this.pending.set(id, (response) => {
        finish();
        if ('error' in response) reject(new Error(response.error));
        else resolve(response.result as T);
      });
      signal?.addEventListener('abort', abort, { once: true });
      try {
        this.worker.postMessage({ id, ...action } satisfies DjvuRequest);
      } catch (error) {
        finish();
        reject(error);
      }
    });
  }

  destroy(error = 'DjVu document is closed') {
    if (this.closed) return;
    this.closed = true;
    this.worker.terminate();
    for (const [id, finish] of this.pending) finish({ id, error });
  }
}
