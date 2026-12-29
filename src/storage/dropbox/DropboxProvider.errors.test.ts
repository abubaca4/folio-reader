import { createMemoryKV } from '@/storage/tests/memoryKeyValue';
import { expect, it, vi } from 'vitest';
import { en } from '@/i18n/en';
import { ru } from '@/i18n/ru';
import { type CloudErrorCode, CloudStorageError, formatCloudError } from '@/storage/errors';
import { DropboxProvider } from './DropboxProvider';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

const createProviderForError = (impl: typeof fetch) =>
  new DropboxProvider({
    appKey: 'app-key',
    fetchFn: impl,
    tokenStorage: createMemoryKV({
      'folio-reader:dropbox:tokens:dropbox:default': JSON.stringify({
        accessToken: 'valid-token',
        expiresAt: 9_999_999_999,
      }),
    }),
    pkceStorage: createMemoryKV(),
    now: () => 1_000,
  });

const cases: Array<{
  name: string;
  status: number;
  body: unknown;
  expectedCode: CloudErrorCode;
  op?: 'write' | 'list' | 'download';
}> = [
  {
    name: '409 path/insufficient_space/',
    status: 409,
    body: {
      error_summary: 'path/insufficient_space/...',
      error: { '.tag': 'path', reason: { '.tag': 'insufficient_space' } },
    },
    expectedCode: 'INSUFFICIENT_SPACE',
    op: 'write',
  },
  {
    name: '409 nested insufficient_space without error_summary',
    status: 409,
    body: { error: { '.tag': 'path', path: { '.tag': 'insufficient_space' } } },
    expectedCode: 'INSUFFICIENT_SPACE',
    op: 'write',
  },
  {
    name: '401 expired_access_token',
    status: 401,
    body: { error_summary: 'expired_access_token/...' },
    expectedCode: 'AUTH_EXPIRED',
  },
  {
    name: '401 invalid_access_token / user_suspended',
    status: 401,
    body: { error_summary: 'user_suspended/' },
    expectedCode: 'AUTH_EXPIRED',
  },
  {
    name: '403 missing_scope',
    status: 403,
    body: { error_summary: 'missing_scope/files.content.write' },
    expectedCode: 'MISSING_PERMISSIONS',
  },
  {
    name: '403 no_write_permission',
    status: 403,
    body: { error_summary: 'no_write_permission/' },
    expectedCode: 'MISSING_PERMISSIONS',
  },
  {
    name: '409 path/not_found/',
    status: 409,
    body: { error_summary: 'path/not_found/...' },
    expectedCode: 'NOT_FOUND',
    op: 'download',
  },
  {
    name: '409 path/not_file/',
    status: 409,
    body: { error_summary: 'path/not_file/...' },
    expectedCode: 'NOT_FILE',
    op: 'download',
  },
  {
    name: '409 path/not_folder/',
    status: 409,
    body: { error_summary: 'path/not_folder/...' },
    expectedCode: 'NOT_FOLDER',
  },
  {
    name: '409 path/conflict/file/',
    status: 409,
    body: { error_summary: 'path/conflict/file/' },
    expectedCode: 'CONFLICT',
    op: 'write',
  },
  {
    name: '409 malformed_path / disallowed_name',
    status: 409,
    body: { error_summary: 'malformed_path/' },
    expectedCode: 'INVALID_PATH',
  },
  {
    name: '409 restricted_content',
    status: 409,
    body: { error_summary: 'restricted_content/' },
    expectedCode: 'RESTRICTED_CONTENT',
    op: 'download',
  },
  {
    name: '429 too_many_requests',
    status: 429,
    body: { error_summary: 'too_many_requests/...' },
    expectedCode: 'RATE_LIMITED',
  },
  {
    name: '409 too_many_write_operations',
    status: 409,
    body: { error_summary: 'too_many_write_operations/...' },
    expectedCode: 'RATE_LIMITED',
    op: 'write',
  },
  {
    name: '413 payload_too_large',
    status: 413,
    body: { error_summary: 'payload_too_large/' },
    expectedCode: 'PAYLOAD_TOO_LARGE',
    op: 'write',
  },
  {
    name: '503 server unavailable',
    status: 503,
    body: { error_summary: 'service_unavailable' },
    expectedCode: 'SERVER_ERROR',
  },
];

const translateEn = (k: keyof typeof en, params?: Record<string, string | number>) => {
  let s: string = en[k];
  if (params) {
    for (const [pk, pv] of Object.entries(params)) {
      s = s.replaceAll(`{${pk}}`, String(pv));
    }
  }
  return s;
};
const translateRu = (k: keyof typeof ru, params?: Record<string, string | number>) => {
  let s: string = ru[k];
  if (params) {
    for (const [pk, pv] of Object.entries(params)) {
      s = s.replaceAll(`{${pk}}`, String(pv));
    }
  }
  return s;
};

it.each(cases)('maps Dropbox API error $name and localizes the result', async (tc) => {
  const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    const provider = createProviderForError(async () => jsonResponse(tc.body, tc.status));
    let caught: unknown;
    try {
      if (tc.op === 'write') {
        await provider.writeSyncFile('progress-index.json.gz', new Uint8Array([1, 2]));
      } else if (tc.op === 'download') {
        await provider.downloadFileStream('Books/Missing.epub');
      } else {
        await provider.listDirectory('');
      }
    } catch (err) {
      caught = err;
    }
    expect(caught, tc.name).toBeInstanceOf(CloudStorageError);
    const cloudErr = caught as CloudStorageError;
    expect(cloudErr.code, tc.name).toBe(tc.expectedCode);
    expect(cloudErr.providerType).toBe('dropbox');
    expect(cloudErr.status).toBe(tc.status);
    expect(cloudErr.rawDetail).toBeTruthy();

    const msgEn = formatCloudError(cloudErr, translateEn);
    const msgRu = formatCloudError(cloudErr, translateRu);
    expect(msgEn).not.toContain('error_summary');
    expect(msgRu).not.toContain('error_summary');
    expect(msgEn.length).toBeGreaterThan(10);
    expect(msgRu.length).toBeGreaterThan(10);
  } finally {
    consoleErrorSpy.mockRestore();
  }
});

it('formats insufficient Dropbox space in English and Russian', () => {
  const spaceErr = new CloudStorageError({
    code: 'INSUFFICIENT_SPACE',
    providerType: 'dropbox',
    status: 409,
    rawDetail: 'path/insufficient_space/',
  });
  expect(formatCloudError(spaceErr, translateEn)).toBe(
    'Your Dropbox storage is full. Free up space in Dropbox to continue syncing.'
  );
  expect(formatCloudError(spaceErr, translateRu)).toBe(
    'В вашем Dropbox закончилось место. Освободите место в Dropbox, чтобы продолжить синхронизацию.'
  );
});

it('maps and localizes a Dropbox network error', async () => {
  const consoleWarnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    const offlineProvider = createProviderForError(async () => {
      throw new TypeError('Failed to fetch');
    });
    let netErr: unknown;
    try {
      await offlineProvider.listDirectory('');
    } catch (err) {
      netErr = err;
    }
    expect(netErr).toBeInstanceOf(CloudStorageError);
    expect((netErr as CloudStorageError).code).toBe('NETWORK_ERROR');
    expect(formatCloudError(netErr, translateEn)).toContain('Network error');
    expect(formatCloudError(netErr, translateRu)).toContain('Ошибка сети');
  } finally {
    consoleWarnSpy.mockRestore();
  }
});
