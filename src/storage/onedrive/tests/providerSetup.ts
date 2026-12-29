import { vi } from 'vitest';
import { OneDriveProvider, type OneDriveProviderOptions } from '../OneDriveProvider';

export const SIGNED_URL = 'https://storage.example.test/download?token=signed';
export const MODIFIED = '2026-01-02T03:04:05Z';
export const book = {
  id: 'book-id',
  name: 'A #%.epub',
  file: {},
  size: 12,
  eTag: '"graph-tag"',
  lastModifiedDateTime: MODIFIED,
};
export const notFound = () => new Response(null, { status: 404 });

export const noContent = () => new Response(null, { status: 204 });
export const folder = (id: string) => Response.json({ id, folder: {} });
export const unauthorized = (code = 'InvalidAuthenticationToken') =>
  Response.json(
    {
      error: { code, message: `Private file ${book.name} at ${SIGNED_URL}` },
    },
    { status: 401 }
  );
export const UPLOAD_URL = 'https://storage.example.test/upload?token=upload-secret';
export const CHUNK_SIZE = 10 * 1024 * 1024;

export function setup(
  responses: Response[],
  booksSubfolder = '',
  canWrite?: boolean,
  booksRoot?: OneDriveProviderOptions['booksRoot'],
  simpleUploadLimitBytes?: number
) {
  const fetchFn = vi.fn<typeof fetch>();
  for (const response of responses) fetchFn.mockResolvedValueOnce(response);
  fetchFn.mockRejectedValue(new Error('Unexpected request'));
  const options = {
    sourceId: 'onedrive:personal',
    displayName: 'Personal OneDrive',
    booksSubfolder,
    booksRoot,
    canWrite,
    simpleUploadLimitBytes,
    accountId: 'personal-id',
    getAccessToken: vi.fn(async (forceRefresh?: boolean) =>
      forceRefresh ? 'refreshed-token' : 'graph-token'
    ),
    isAuthenticated: vi.fn(async () => true),
    authenticate: vi.fn(async () => {}),
    logout: vi.fn(async () => {}),
    fetchFn,
  };
  const provider = new OneDriveProvider(options);
  const urls = () => fetchFn.mock.calls.map(([url]) => String(url));
  const init = (i: number) => fetchFn.mock.calls[i]?.[1];
  return { provider, options, fetchFn, urls, init };
}

export const urlPaths = (urls: string[]) =>
  urls.map((url) => new URL(url).pathname.replace('/v1.0/me/drive', ''));
