import { buildApiError, DropboxApiError, throwLoggedError } from './apiErrors';

export const DROPBOX_API_BASE = 'https://api.dropboxapi.com/2';
const DROPBOX_CONTENT_BASE = 'https://content.dropboxapi.com/2';

/**
 * Encode `Dropbox-API-Arg` header value escaping non-ASCII code points (`> \u007e`)
 * because HTTP headers must remain 7-bit/ISO-8859-1 safe for Cyrillic/Unicode paths.
 */
export function encodeDropboxApiArg(arg: Record<string, unknown>): string {
  return JSON.stringify(arg).replace(/[\u007f-\uffff]/g, (ch) => {
    return `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`;
  });
}

export async function performFetch(
  fetchFn: typeof fetch,
  input: RequestInfo | URL,
  init?: RequestInit
): Promise<Response> {
  try {
    return await fetchFn(input, init);
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      throw err;
    }
    const raw = err instanceof Error ? err.message : String(err);
    console.warn('[DropboxProvider] Network request failed:', err);
    throw new DropboxApiError('Dropbox network request failed', 0, undefined, 'NETWORK_ERROR', raw);
  }
}

export class DropboxApi {
  constructor(
    private readonly fetchFn: typeof fetch,
    private readonly authorize: (request: (token: string) => Promise<Response>) => Promise<Response>
  ) {}

  postContent(
    endpoint: string,
    arg: Record<string, unknown>,
    options: { body?: Uint8Array<ArrayBuffer>; range?: string; signal?: AbortSignal } = {}
  ): Promise<Response> {
    const { body, range, signal } = options;
    return this.authorize((token) =>
      performFetch(this.fetchFn, DROPBOX_CONTENT_BASE + endpoint, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Dropbox-API-Arg': encodeDropboxApiArg(arg),
          ...(body && { 'Content-Type': 'application/octet-stream' }),
          ...(range && { Range: range }),
        },
        body,
        signal,
      })
    );
  }

  postRpc(endpoint: string, payload: Record<string, unknown>): Promise<Response> {
    return this.authorize((token) =>
      performFetch(this.fetchFn, DROPBOX_API_BASE + endpoint, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(payload),
      })
    );
  }

  async apiRpc<T>(endpoint: string, payload: Record<string, unknown>): Promise<T> {
    const result = await this.apiRpcNoThrow<T>(endpoint, payload);
    if (!result.ok) {
      throwLoggedError(result.err, endpoint);
    }
    return result.data;
  }

  async apiRpcNoThrow<T>(
    endpoint: string,
    payload: Record<string, unknown>
  ): Promise<{ ok: true; data: T } | { ok: false; err: DropboxApiError }> {
    const response = await this.postRpc(endpoint, payload);

    if (!response.ok) {
      const err = await buildApiError(response, `Dropbox API ${endpoint} failed`);
      return { ok: false, err };
    }
    return { ok: true, data: (await response.json()) as T };
  }
}
