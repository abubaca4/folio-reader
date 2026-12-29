import { readResponseStream } from '@/utils/streams/readResponseStream';
import { parseContentRangeHeader, type RangeDownloadResponse } from '@/storage/providers';

export function downloadRangeResponse(response: Response): RangeDownloadResponse {
  const contentRange = parseContentRangeHeader(response.headers.get('Content-Range'));
  const lenHdr = response.headers.get('Content-Length');
  const contentLen = lenHdr ? Number(lenHdr) : NaN;
  const totalSize =
    contentRange.totalSize ??
    (response.status === 200 && Number.isFinite(contentLen) && contentLen >= 0
      ? contentLen
      : undefined);
  const eTag = response.headers.get('ETag')?.trim() || undefined;
  const lmHdr = response.headers.get('Last-Modified');
  const parsedLm = lmHdr ? Date.parse(lmHdr) : NaN;
  const lastModified = Number.isFinite(parsedLm) && parsedLm > 0 ? parsedLm : undefined;

  return {
    stream: readResponseStream(response),
    status: response.status,
    contentRangeStart: contentRange.start,
    contentRangeEnd: contentRange.end,
    totalSize,
    eTag,
    lastModified,
  };
}
