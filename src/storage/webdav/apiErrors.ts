import { type CloudErrorCode, CloudStorageError } from '@/storage/errors';

export class WebDavApiError extends CloudStorageError {
  constructor(
    message: string,
    status: number,
    code: CloudErrorCode = 'UNKNOWN',
    rawDetail?: string
  ) {
    super({
      code,
      providerType: 'webdav',
      status,
      rawDetail,
      message,
    });
    this.name = 'WebDavApiError';
  }
}

function mapWebDavErrorCode(status: number): CloudErrorCode {
  if (status === 401) return 'AUTH_EXPIRED';
  if (status === 403 || status === 405) return 'MISSING_PERMISSIONS';
  if (status === 404) return 'NOT_FOUND';
  if (status === 409 || status === 412) return 'CONFLICT';
  if (status === 413) return 'PAYLOAD_TOO_LARGE';
  if (status === 429) return 'RATE_LIMITED';
  if (status === 507) return 'INSUFFICIENT_SPACE';
  if (status >= 500 && status <= 599) return 'SERVER_ERROR';
  if (status === 0) return 'NETWORK_ERROR';
  return 'UNKNOWN';
}

export async function buildHttpError(response: Response, context: string): Promise<WebDavApiError> {
  let rawDetail = `HTTP ${response.status}`;
  try {
    const text = await response.text();
    if (text) {
      rawDetail = `${response.status}: ${text.slice(0, 300)}`;
    }
  } catch {
    // Ignore body read failures.
  }
  const code = mapWebDavErrorCode(response.status);
  console.error(`[WebDavProvider] ${context}:`, { status: response.status, code, rawDetail });
  return new WebDavApiError(
    `WebDAV ${context} failed (${response.status})`,
    response.status,
    code,
    rawDetail
  );
}
