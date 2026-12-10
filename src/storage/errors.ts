import type { TranslationKey } from '@/i18n';

export type CloudErrorCode =
  | 'INSUFFICIENT_SPACE'
  | 'AUTH_EXPIRED'
  | 'MISSING_PERMISSIONS'
  | 'NOT_FOUND'
  | 'NOT_FILE'
  | 'NOT_FOLDER'
  | 'CONFLICT'
  | 'INVALID_PATH'
  | 'RESTRICTED_CONTENT'
  | 'RATE_LIMITED'
  | 'PAYLOAD_TOO_LARGE'
  | 'SERVER_ERROR'
  | 'NETWORK_ERROR'
  | 'MIXED_CONTENT'
  | 'SUBFOLDER_CREATE_FAILED'
  | 'RANGE_NOT_SATISFIABLE'
  | 'UNKNOWN';

export class CloudStorageError extends Error {
  readonly code: CloudErrorCode;
  readonly providerType: string;
  readonly status?: number;
  readonly rawDetail?: string;

  constructor(params: {
    code: CloudErrorCode;
    providerType: string;
    status?: number;
    rawDetail?: string;
    message?: string;
  }) {
    super(params.message ?? `${params.providerType} error: ${params.code}`);
    this.name = 'CloudStorageError';
    this.code = params.code;
    this.providerType = params.providerType;
    this.status = params.status;
    this.rawDetail = params.rawDetail;
  }
}

const ERROR_CODE_TO_I18N_KEY: Record<CloudErrorCode, TranslationKey> = {
  INSUFFICIENT_SPACE: 'cloudError.INSUFFICIENT_SPACE',
  AUTH_EXPIRED: 'cloudError.AUTH_EXPIRED',
  MISSING_PERMISSIONS: 'cloudError.MISSING_PERMISSIONS',
  NOT_FOUND: 'cloudError.NOT_FOUND',
  NOT_FILE: 'cloudError.NOT_FILE',
  NOT_FOLDER: 'cloudError.NOT_FOLDER',
  CONFLICT: 'cloudError.CONFLICT',
  INVALID_PATH: 'cloudError.INVALID_PATH',
  RESTRICTED_CONTENT: 'cloudError.RESTRICTED_CONTENT',
  RATE_LIMITED: 'cloudError.RATE_LIMITED',
  PAYLOAD_TOO_LARGE: 'cloudError.PAYLOAD_TOO_LARGE',
  SERVER_ERROR: 'cloudError.SERVER_ERROR',
  NETWORK_ERROR: 'cloudError.NETWORK_ERROR',
  MIXED_CONTENT: 'cloudError.MIXED_CONTENT',
  SUBFOLDER_CREATE_FAILED: 'cloudError.SUBFOLDER_CREATE_FAILED',
  RANGE_NOT_SATISFIABLE: 'cloudError.RANGE_NOT_SATISFIABLE',
  UNKNOWN: 'cloudError.UNKNOWN',
};

function formatProviderDisplayName(providerType?: string): string {
  switch ((providerType ?? '').toLowerCase()) {
    case 'dropbox':
      return 'Dropbox';
    case 'gdrive':
    case 'gdrive-appdata':
      return 'Google Drive';
    case 'webdav':
      return 'WebDAV';
    case 'onedrive':
      return 'OneDrive';
    default:
      return 'Dropbox';
  }
}

export type CloudErrorLike =
  | CloudStorageError
  | {
      errorCode?: CloudErrorCode;
      errorProvider?: string;
    };

/**
 * Formats any cloud/sync error or SyncEngine result into a clean localized user message.
 * Never surfaces raw provider JSON payloads or HTTP stack details to the end user.
 */
export function formatCloudError(
  err: unknown,
  t: (key: TranslationKey, params?: Record<string, string | number>) => string
): string {
  if (err instanceof CloudStorageError) {
    return t(ERROR_CODE_TO_I18N_KEY[err.code], {
      provider: formatProviderDisplayName(err.providerType),
    });
  }

  if (err && typeof err === 'object' && 'errorCode' in err) {
    const code = (err as { errorCode?: CloudErrorCode }).errorCode;
    const provider = (err as { errorProvider?: string }).errorProvider;
    if (code && code in ERROR_CODE_TO_I18N_KEY) {
      return t(ERROR_CODE_TO_I18N_KEY[code], {
        provider: formatProviderDisplayName(provider),
      });
    }
  }

  if (err instanceof TypeError) {
    return t('cloudError.NETWORK_ERROR');
  }

  if (err instanceof Error) {
    const msg = err.message.toLowerCase();
    if (
      msg.includes('network') ||
      msg.includes('failed to fetch') ||
      msg.includes('load failed') ||
      msg.includes('networkerror')
    ) {
      return t('cloudError.NETWORK_ERROR');
    }
  }

  return t('cloudError.UNKNOWN', {
    provider: formatProviderDisplayName('dropbox'),
  });
}
