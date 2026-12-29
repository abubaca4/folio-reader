import {
  type RangeDownloadOptions,
  type RangeDownloadResponse,
  formatHttpRangeHeader,
  parseContentRangeHeader,
} from '@/storage/providers';
import { error, parseAbsoluteUrl, type OneDriveGraph } from './graph';
import { DOWNLOAD_URL, fileSize, itemUrl, modifiedTime, type DriveItem } from './items';

export async function download(
  api: OneDriveGraph,
  item: DriveItem,
  options?: RangeDownloadOptions
): Promise<RangeDownloadResponse> {
  if (!item.file || item.remoteItem) throw error('NOT_FILE');
  let downloadUrl = item[DOWNLOAD_URL];
  if (!downloadUrl) {
    // Graph can omit the annotation on a path lookup. Use the item's stable ID
    // rather than /content, whose authenticated redirect is blocked by browser CORS.
    const target = itemUrl(item.id);
    const getUrl = async (url: string): Promise<string | undefined> => {
      const response = await api.graph('resolve download URL by ID', url, {
        signal: options?.signal,
      });
      return ((await response.json()) as Pick<DriveItem, typeof DOWNLOAD_URL>)[DOWNLOAD_URL];
    };
    downloadUrl = await getUrl(`${target}?select=id,${DOWNLOAD_URL}`);
    if (!downloadUrl) downloadUrl = await getUrl(target);
  }
  const url = parseAbsoluteUrl(downloadUrl);
  if (url?.protocol !== 'https:' || url.username || url.password) {
    console.warn('[OneDrive] Cannot download file', {
      reason: downloadUrl ? 'invalid_download_url' : 'missing_download_url',
    });
    throw error('UNKNOWN', undefined, 'Invalid OneDrive download URL');
  }
  const range = formatHttpRangeHeader(options);
  const response = await api.signedRequest('download file', url, {
    headers: range ? { Range: range } : undefined,
    signal: options?.signal,
  });
  if (!response.body)
    throw error('NETWORK_ERROR', response.status, 'Missing OneDrive download body');
  const { start, end, totalSize } = parseContentRangeHeader(response.headers.get('Content-Range'));
  return {
    stream: response.body,
    status: response.status,
    contentRangeStart: start,
    contentRangeEnd: end,
    // Content-Range may not be CORS-exposed; don't mistake a partial Content-Length for the file size.
    totalSize: totalSize ?? fileSize(item),
    eTag: item.eTag,
    lastModified: modifiedTime(item),
  };
}
