import { CloudStorageError } from '@/storage/errors';

export class DownloadInterruptedError extends CloudStorageError {
  readonly downloadedBytes: number;
  readonly totalSize: number;
  readonly percent: number;
  readonly causeError?: unknown;

  constructor(params: {
    providerType: string;
    downloadedBytes: number;
    totalSize: number;
    causeError?: unknown;
  }) {
    const pct =
      params.totalSize > 0
        ? Math.min(99, Math.round((params.downloadedBytes / params.totalSize) * 100))
        : 0;
    super({
      code: 'NETWORK_ERROR',
      providerType: params.providerType,
      message: `Download interrupted at ${pct}% (${params.downloadedBytes} / ${params.totalSize} bytes)`,
    });
    this.name = 'DownloadInterruptedError';
    this.downloadedBytes = params.downloadedBytes;
    this.totalSize = params.totalSize;
    this.percent = pct;
    this.causeError = params.causeError;
  }
}

export function isAbortError(err: unknown): boolean {
  return err instanceof DOMException && err.name === 'AbortError';
}

export function isTransientDownloadError(err: unknown): boolean {
  if (isAbortError(err)) return false;
  if (err instanceof CloudStorageError) {
    if (
      err.code === 'AUTH_EXPIRED' ||
      err.code === 'MISSING_PERMISSIONS' ||
      err.code === 'NOT_FOUND' ||
      err.code === 'RANGE_NOT_SATISFIABLE' ||
      err.code === 'INVALID_PATH'
    ) {
      return false;
    }
    if (err.status && [408, 429, 502, 503, 504].includes(err.status)) {
      return true;
    }
    return (
      err.code === 'NETWORK_ERROR' || err.code === 'RATE_LIMITED' || err.code === 'SERVER_ERROR'
    );
  }
  if (err instanceof TypeError) return true;
  return err instanceof Error;
}

export function isTransportFailure(err: unknown): boolean {
  return (
    err instanceof TypeError ||
    (err instanceof CloudStorageError &&
      (err.code === 'NETWORK_ERROR' || err.status === 408 || err.status === 504))
  );
}

export async function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return;
  if (signal?.aborted) {
    throw new DOMException('Aborted', 'AbortError');
  }
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException('Aborted', 'AbortError'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
