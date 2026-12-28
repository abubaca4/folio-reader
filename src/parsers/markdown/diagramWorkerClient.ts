const RENDER_TIMEOUT_MS = 5000;

export class DiagramWorkerClient {
  private readonly worker = new Worker(new URL('./mermaid.worker.ts', import.meta.url), {
    type: 'module',
  });
  private closed = false;

  static open() {
    if (typeof Worker === 'undefined') return;
    try {
      return new DiagramWorkerClient();
    } catch {
      // Sandboxed contexts can expose Worker while rejecting its constructor.
      return undefined;
    }
  }

  // The parser submits diagrams sequentially within a single parse job.
  render(source: string, signal?: AbortSignal): Promise<string | undefined> {
    if (this.closed || signal?.aborted) return Promise.resolve(undefined);
    return new Promise((resolve) => {
      const finish = (svg?: string) => {
        clearTimeout(timeout);
        signal?.removeEventListener('abort', fail);
        this.worker.onmessage = null;
        this.worker.onerror = null;
        this.worker.onmessageerror = null;
        resolve(svg);
      };
      const fail = () => {
        this.close();
        finish();
      };
      const timeout = setTimeout(fail, RENDER_TIMEOUT_MS);
      signal?.addEventListener('abort', fail, { once: true });
      this.worker.onmessage = ({ data }: MessageEvent<string | undefined>) => finish(data);
      this.worker.onerror = (error) => {
        error.preventDefault();
        fail();
      };
      this.worker.onmessageerror = fail;
      try {
        this.worker.postMessage(source);
      } catch {
        fail();
      }
    });
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.worker.terminate();
  }
}
