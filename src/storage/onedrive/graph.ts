import { CloudStorageError, type CloudErrorCode } from '@/storage/errors';

const GRAPH_ORIGIN = 'https://graph.microsoft.com';
export const DRIVE = `${GRAPH_ORIGIN}/v1.0/me/drive`;
export const ROOT = `${DRIVE}/root`;

export function error(code: CloudErrorCode, status?: number, message?: string): CloudStorageError {
  return new CloudStorageError({ code, status, message, providerType: 'onedrive' });
}

const STATUS_CODES: Partial<Record<number, CloudErrorCode>> = {
  400: 'INVALID_PATH',
  401: 'AUTH_EXPIRED',
  403: 'MISSING_PERMISSIONS',
  404: 'NOT_FOUND',
  409: 'CONFLICT',
  412: 'CONFLICT',
  413: 'PAYLOAD_TOO_LARGE',
  416: 'RANGE_NOT_SATISFIABLE',
  429: 'RATE_LIMITED',
  507: 'INSUFFICIENT_SPACE',
};

export function parseAbsoluteUrl(raw?: string): URL | undefined {
  if (!raw) return undefined;
  try {
    return new URL(raw);
  } catch {
    return undefined;
  }
}

// Never copy unknown server strings into diagnostics, even if supplied as an error code.
const SAFE_GRAPH_CODES = new Set([
  'InvalidAuthenticationToken',
  'invalidAudience',
  'unauthenticated',
  'invalid_grant',
  'insufficient_claims',
  'accessDenied',
  'Authorization_RequestDenied',
  'itemNotFound',
  'nameAlreadyExists',
  'invalidRequest',
  'quotaLimitReached',
  'activityLimitReached',
]);

export function discard(response: Response): void {
  void response.body?.cancel().catch(() => {});
}

export function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === 'AbortError';
}

function responseError(status: number, rawDetail?: string): CloudStorageError {
  const code = STATUS_CODES[status] ?? (status >= 500 ? 'SERVER_ERROR' : 'UNKNOWN');
  return new CloudStorageError({ code, status, rawDetail, providerType: 'onedrive' });
}

async function graphErrorCode(response: Response): Promise<string | undefined> {
  try {
    const code = (await response.json())?.error?.code;
    return SAFE_GRAPH_CODES.has(code) ? code : undefined;
  } catch {
    return undefined;
  }
}

export class OneDriveGraph {
  constructor(
    private readonly fetchFn: typeof fetch,
    private readonly getAccessToken: (forceRefresh?: boolean) => Promise<string>
  ) {}

  private async request(operation: string, url: string, init: RequestInit): Promise<Response> {
    init.signal?.throwIfAborted();
    try {
      return await this.fetchFn(url, { cache: 'no-store', credentials: 'omit', ...init });
    } catch (err) {
      if (init.signal?.aborted || isAbortError(err)) throw err;
      console.warn('[OneDrive] Request failed', { operation, code: 'NETWORK_ERROR' });
      throw error('NETWORK_ERROR');
    }
  }

  async graph(
    operation: string,
    url: string,
    init: RequestInit = {},
    expectedStatus?: number
  ): Promise<Response> {
    const parsed = parseAbsoluteUrl(url);
    if (parsed?.origin !== GRAPH_ORIGIN || parsed.username || parsed.password) {
      throw error('UNKNOWN', undefined, 'Unexpected OneDrive Graph URL');
    }
    init.signal?.throwIfAborted();
    const headers = new Headers(init.headers);
    const send = (token: string) => {
      headers.set('Authorization', `Bearer ${token}`);
      return this.request(operation, url, {
        ...init,
        headers: new Headers(headers),
        redirect: 'error',
      });
    };
    let response = await send(await this.getAccessToken());
    if (response.status === 401) {
      const graphCode = await graphErrorCode(response);
      console.warn('[OneDrive] Graph rejected token; retrying with forced refresh', {
        operation,
        status: 401,
        graphCode,
      });
      init.signal?.throwIfAborted();
      let token: string;
      try {
        token = await this.getAccessToken(true);
      } catch {
        init.signal?.throwIfAborted();
        console.warn('[OneDrive] Forced token refresh failed', { operation, status: 401 });
        throw responseError(401, graphCode);
      }
      response = await send(token);
    }
    if (!response.ok && response.status !== expectedStatus) {
      const graphCode = await graphErrorCode(response);
      console.warn('[OneDrive] Graph request failed', {
        operation,
        status: response.status,
        graphCode,
      });
      throw responseError(response.status, graphCode);
    }
    return response;
  }

  async signedRequest(operation: string, url: URL, init: RequestInit): Promise<Response> {
    const response = await this.request(operation, url.href, {
      ...init,
      referrerPolicy: 'no-referrer',
    });
    if (!response.ok) {
      discard(response);
      console.warn('[OneDrive] Signed request failed', { operation, status: response.status });
      throw responseError(response.status);
    }
    return response;
  }
}
