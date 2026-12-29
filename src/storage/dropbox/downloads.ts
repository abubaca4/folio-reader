import { readResponseStream } from '@/utils/streams/readResponseStream';
import { CloudStorageError } from '@/storage/errors';
import {
  formatHttpRangeHeader,
  parseContentRangeHeader,
  type RangeDownloadOptions,
  type RangeDownloadResponse,
} from '@/storage/providers';

import type { DropboxApi } from './api';
import { buildApiError, throwLoggedError } from './apiErrors';
import type { DropboxMetadataItem } from './metadata';

function downloadMetadata(response: Response) {
  let rev: string | undefined;
  let apiSize: number | undefined;
  let lastModified: number | undefined;
  const apiResultRaw = response.headers.get('Dropbox-API-Result');
  if (apiResultRaw) {
    try {
      const meta = JSON.parse(apiResultRaw) as Partial<DropboxMetadataItem>;
      rev = typeof meta.rev === 'string' && meta.rev.trim() ? meta.rev.trim() : undefined;
      if (typeof meta.size === 'number' && Number.isFinite(meta.size) && meta.size >= 0) {
        apiSize = meta.size;
      }
      if (meta.server_modified) {
        const parsedMtime = Date.parse(meta.server_modified);
        if (Number.isFinite(parsedMtime) && parsedMtime > 0) {
          lastModified = parsedMtime;
        }
      }
    } catch {
      // Ignore malformed Dropbox-API-Result JSON header.
    }
  }

  return { rev, apiSize, lastModified };
}

export async function downloadFileRange(
  api: DropboxApi,
  apiPath: string,
  relativePath: string,
  options?: RangeDownloadOptions
): Promise<RangeDownloadResponse> {
  const response = await api.postContent(
    '/files/download',
    { path: apiPath },
    {
      range: formatHttpRangeHeader(options),
      signal: options?.signal,
    }
  );

  if (response.status === 416) {
    throw new CloudStorageError({
      code: 'RANGE_NOT_SATISFIABLE',
      providerType: 'dropbox',
      status: 416,
      message: 'Dropbox download range not satisfiable (416)',
    });
  }

  if (!response.ok && response.status !== 206) {
    const err = await buildApiError(response, `Dropbox download failed for ${relativePath}`);
    throwLoggedError(err, 'downloadFileRange');
  }

  const contentRange = parseContentRangeHeader(response.headers.get('Content-Range'));
  const { rev, apiSize, lastModified } = downloadMetadata(response);
  const lenHdr = response.headers.get('Content-Length');
  const contentLen = lenHdr ? Number(lenHdr) : NaN;
  const totalSize =
    apiSize ??
    contentRange.totalSize ??
    (response.status === 200 && Number.isFinite(contentLen) && contentLen >= 0
      ? contentLen
      : undefined);

  return {
    stream: readResponseStream(response),
    status: response.status,
    contentRangeStart: contentRange.start,
    contentRangeEnd: contentRange.end,
    totalSize,
    eTag: rev,
    rev,
    lastModified,
  };
}
