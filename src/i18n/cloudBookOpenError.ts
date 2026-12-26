import { BookParseError } from '@/parsers/import/bookParseError';
import { CloudStorageError, formatCloudError } from '@/storage/errors';
import { DownloadInterruptedError } from '@/sync/resumableDownload';
import { formatBytes } from '@/utils/formatBytes';
import type { t as translate } from './index';

export function formatCloudBookOpenFallback(error: unknown, t: typeof translate) {
  console.error('[LibraryView] Cloud open failed:', error);
  if (error instanceof BookParseError) return t('library.unreadableBook', { name: error.fileName });
  if (error instanceof DownloadInterruptedError) {
    return t('library.downloadInterrupted', {
      percent: error.percent,
      downloaded: formatBytes(error.downloadedBytes),
      total: error.totalSize > 0 ? formatBytes(error.totalSize) : '?',
    });
  }
  if (error instanceof CloudStorageError || error instanceof TypeError)
    return formatCloudError(error, t);
  return undefined;
}
