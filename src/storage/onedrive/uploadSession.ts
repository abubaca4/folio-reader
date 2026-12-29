import { CloudStorageError, type CloudErrorCode } from '@/storage/errors';
import { discard, error, isAbortError, parseAbsoluteUrl, type OneDriveGraph } from './graph';

// Session slices stay aligned to 320 KiB (10 MiB = 32 x 320 KiB).
const UPLOAD_CHUNK_SIZE = 10 * 1024 * 1024;
const MAX_FRAGMENT_FAILURES = 3;
const MAX_SESSION_RECREATIONS = 2;
const JSON_HEADERS = { 'Content-Type': 'application/json' };

function canRetryFragment(code?: CloudErrorCode, status?: number): boolean {
  return code === 'NETWORK_ERROR' || status === 416 || (status !== undefined && status >= 500);
}

function abortableDelay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException('Aborted', 'AbortError'));
    };
    if (signal?.aborted) {
      reject(new DOMException('Aborted', 'AbortError'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export class OneDriveUploadSession {
  constructor(private readonly api: OneDriveGraph) {}

  private async createUploadSession(target: string, signal?: AbortSignal): Promise<URL> {
    const session = await this.api.graph('create upload session', `${target}/createUploadSession`, {
      method: 'POST',
      headers: JSON_HEADERS,
      signal,
      body: JSON.stringify({ item: { '@microsoft.graph.conflictBehavior': 'replace' } }),
    });
    const { uploadUrl } = (await session.json()) as { uploadUrl?: string };
    const url = parseAbsoluteUrl(uploadUrl);
    if (url?.protocol !== 'https:' || url.username || url.password) {
      throw error('UNKNOWN', undefined, 'Invalid OneDrive upload URL');
    }
    return url;
  }

  private async uploadSessionNextOffset(url: URL, signal?: AbortSignal): Promise<number | null> {
    const response = await this.api.signedRequest('get upload session status', url, {
      method: 'GET',
      signal,
    });
    const body = (await response.json().catch(() => null)) as {
      nextExpectedRanges?: unknown;
    } | null;
    discard(response);
    const range = Array.isArray(body?.nextExpectedRanges) ? body.nextExpectedRanges[0] : undefined;
    if (typeof range !== 'string') return null;
    const start = Number.parseInt(range.split('-', 1)[0] ?? '', 10);
    return Number.isSafeInteger(start) && start >= 0 ? start : null;
  }

  private async recoverFragment(
    url: URL,
    err: unknown,
    failures: number,
    signal?: AbortSignal
  ): Promise<number | null | 'expired'> {
    if (signal?.aborted || isAbortError(err)) throw err;
    const { status, code } = err instanceof CloudStorageError ? err : {};
    if (status === 404) return 'expired';

    // Resume after network or server failures, or after a 416 for a fragment
    // Graph already holds. The status endpoint supplies the next byte to send.
    if (!canRetryFragment(code, status) || failures >= MAX_FRAGMENT_FAILURES) throw err;
    await abortableDelay(250 * 2 ** failures, signal);
    try {
      return await this.uploadSessionNextOffset(url, signal);
    } catch (statusErr) {
      if (signal?.aborted || isAbortError(statusErr)) throw statusErr;
      return statusErr instanceof CloudStorageError && statusErr.status === 404 ? 'expired' : null;
    }
  }

  async upload(
    target: string,
    file: File,
    onProgress?: (loaded: number, total: number) => void,
    signal?: AbortSignal
  ): Promise<void> {
    let url = await this.createUploadSession(target, signal);
    let completed = false;
    let start = 0;
    let failures = 0;
    let recreations = 0;
    try {
      while (start < file.size) {
        signal?.throwIfAborted();
        const end = Math.min(start + UPLOAD_CHUNK_SIZE, file.size);
        let response: Response;
        try {
          // Fetch derives Content-Length from the Blob; browsers forbid setting it explicitly.
          response = await this.api.signedRequest('upload fragment', url, {
            method: 'PUT',
            signal,
            redirect: 'error',
            headers: { 'Content-Range': `bytes ${start}-${end - 1}/${file.size}` },
            body: file.slice(start, end),
          });
        } catch (err) {
          const recovery = await this.recoverFragment(url, err, failures, signal);
          if (recovery === 'expired' && recreations >= MAX_SESSION_RECREATIONS) throw err;
          if (recovery === 'expired') {
            recreations++;
            failures = 0;
            start = 0;
            url = await this.createUploadSession(target, signal);
            continue;
          }
          failures++;
          if (recovery !== null && recovery < file.size) start = recovery;
          continue;
        }
        discard(response);
        const final = end === file.size;
        if (final ? response.status !== 200 && response.status !== 201 : response.status !== 202) {
          throw error('UNKNOWN', response.status, 'Unexpected OneDrive upload fragment status');
        }
        completed = final;
        failures = 0;
        start = end;
        onProgress?.(end, file.size);
      }
    } finally {
      if (!completed) {
        // Use a separate request so cancellation still works after the upload signal aborts.
        void this.api
          .signedRequest('cancel upload session', url, {
            method: 'DELETE',
            redirect: 'error',
          })
          .then(discard, () => {});
      }
    }
  }
}
