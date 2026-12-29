import { type CloudErrorCode, CloudStorageError } from '../errors';

export class DropboxApiError extends CloudStorageError {
  readonly summary?: string;

  constructor(
    message: string,
    status: number,
    summary?: string,
    code: CloudErrorCode = 'UNKNOWN',
    rawDetail?: string
  ) {
    super({
      code,
      providerType: 'dropbox',
      status,
      rawDetail: rawDetail ?? summary,
      message,
    });
    this.name = 'DropboxApiError';
    this.summary = summary;
  }
}

function collectDropboxErrorTags(value: unknown, out: string[] = []): string[] {
  if (!value || typeof value !== 'object') return out;
  if (Array.isArray(value)) {
    for (const item of value) collectDropboxErrorTags(item, out);
    return out;
  }
  const obj = value as Record<string, unknown>;
  if (typeof obj['.tag'] === 'string') {
    out.push(obj['.tag'].toLowerCase());
  }
  for (const val of Object.values(obj)) {
    if (val && typeof val === 'object') {
      collectDropboxErrorTags(val, out);
    }
  }
  return out;
}

const errorTags: ReadonlyArray<readonly [CloudErrorCode, readonly string[]]> = [
  [
    'AUTH_EXPIRED',
    ['invalid_access_token', 'expired_access_token', 'user_suspended', 'invalid_grant'],
  ],
  ['MISSING_PERMISSIONS', ['missing_scope', 'no_write_permission']],
  ['INSUFFICIENT_SPACE', ['insufficient_space']],
  ['RATE_LIMITED', ['too_many_requests', 'too_many_write_operations']],
  ['PAYLOAD_TOO_LARGE', ['payload_too_large']],
  ['RESTRICTED_CONTENT', ['restricted_content']],
  ['INVALID_PATH', ['malformed_path', 'disallowed_name']],
  ['NOT_FILE', ['not_file']],
  ['NOT_FOLDER', ['not_folder']],
  ['NOT_FOUND', ['not_found']],
  ['CONFLICT', ['conflict']],
];

function mapDropboxErrorCode(
  status: number,
  summary?: string,
  tags: readonly string[] = []
): CloudErrorCode {
  const hay = `${(summary ?? '').toLowerCase()} ${tags.join(' ')}`;
  for (const [code, patterns] of errorTags) {
    if (patterns.some((pattern) => hay.includes(pattern))) return code;
  }

  if (status === 401) return 'AUTH_EXPIRED';
  if (status === 403) return 'MISSING_PERMISSIONS';
  if (status === 404) return 'NOT_FOUND';
  if (status === 409) return 'CONFLICT';
  if (status === 413) return 'PAYLOAD_TOO_LARGE';
  if (status === 429) return 'RATE_LIMITED';
  if (status >= 500 && status <= 599) return 'SERVER_ERROR';
  if (status === 0) return 'NETWORK_ERROR';
  return 'UNKNOWN';
}

export async function buildApiError(
  response: Response,
  fallbackMessage: string,
  defaultCode?: CloudErrorCode
): Promise<DropboxApiError> {
  let summary: string | undefined;
  let rawText: string | undefined;
  let tags: string[] = [];
  try {
    const text = await response.text();
    if (text) {
      rawText = text;
      try {
        const json = JSON.parse(text) as Record<string, unknown>;
        summary =
          (typeof json.error_summary === 'string' ? json.error_summary : undefined) ??
          (typeof json.error_description === 'string' ? json.error_description : undefined) ??
          (typeof json.error === 'string' ? json.error : undefined);
        tags = collectDropboxErrorTags(json);
        if (!summary) {
          summary = text;
        }
      } catch {
        summary = text;
      }
    }
  } catch {
    // Ignore body read failures.
  }
  const mapped = mapDropboxErrorCode(response.status, summary, tags);
  const code = mapped === 'UNKNOWN' && defaultCode ? defaultCode : mapped;
  const rawDetail = rawText || summary || `HTTP ${response.status}`;
  const msg = summary
    ? `${fallbackMessage}: ${summary}`
    : `${fallbackMessage} (${response.status})`;
  return new DropboxApiError(msg, response.status, summary, code, rawDetail);
}

export function throwLoggedError(err: DropboxApiError, context: string): never {
  console.error(`[DropboxProvider] ${context}:`, {
    code: err.code,
    status: err.status,
    rawDetail: err.rawDetail ?? err.summary,
  });
  throw err;
}

export function isNotFoundSummary(summary?: string): boolean {
  if (!summary) return false;
  return summary.includes('path/not_found') || summary.includes('path_lookup/not_found');
}
