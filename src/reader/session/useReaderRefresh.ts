import { useCallback, useRef, useState } from 'preact/hooks';
import { useI18n } from '@/i18n';
import { showBookOpenError } from '@/i18n/bookOpenError';
import { BookParseError } from '@/parsers/import/bookParseError';
import { ensureLatestParserVersion } from '@/parsers/refresh/cachedBook';
import { getCloudSyncEngine } from '@/sync/currentEngine';
import type { BookMetadata } from '@/types/book';
import { hasEagerChapters } from '../chapterLoader';
import { useBookOpenRecorder } from './useBookOpenRecorder';

async function settledBeforeTimeout(work: Promise<unknown> | undefined) {
  if (!work) return true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work.then(() => true),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), 2500);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export function useReaderRefresh(
  showToast: (message: string) => void,
  pathHash: string | undefined,
  automaticResume?: boolean
) {
  const { t } = useI18n();
  const [revision, setRevision] = useState(0);
  const attempted = useRef(false);
  const requested = useRef<{ book: BookMetadata; chapter: number } | undefined>(undefined);
  const recordBookOpen = useBookOpenRecorder(pathHash, automaticResume);

  const repairChapter = useCallback((book: BookMetadata, chapter: number) => {
    if (!hasEagerChapters(book) || attempted.current || chapter < 0 || chapter >= book.chapterCount)
      return;
    attempted.current = true;
    requested.current = { book, chapter };
    setRevision((value) => value + 1);
  }, []);

  const refreshForOpen = useCallback(
    async (book: BookMetadata, isActive: () => boolean) => {
      const repair = requested.current;
      requested.current = undefined;
      const chapter = repair?.book.pathHash === book.pathHash ? repair.chapter : undefined;
      attempted.current = chapter !== undefined;
      const engine = getCloudSyncEngine();
      let checkedSource = false;
      const checkSource = (edition: BookMetadata) =>
        engine?.checkRemoteBookUpdate(edition).catch((error: unknown) => {
          if (!isActive()) return;
          showBookOpenError(error, t, showToast, {
            fallback: (failure, translate) =>
              failure instanceof BookParseError
                ? translate('reader.bookUpdateUnreadable', { name: failure.fileName })
                : null,
          });
        });
      const metadata = await ensureLatestParserVersion(book, {
        repairChapter: chapter,
        beforeRefresh: (edition) => {
          checkedSource = true;
          return settledBeforeTimeout(checkSource(edition));
        },
        onAttempt: () => {
          if (isActive()) attempted.current = true;
        },
        onFailure: (error) => {
          if (!isActive()) return;
          showBookOpenError(error, t, showToast, {
            fallback: () => t('reader.cachedRefreshFailed', { name: error.fileName }),
          });
        },
      });
      return { metadata, checkSource: checkedSource ? undefined : checkSource };
    },
    [showToast, t]
  );

  return { revision, refreshForOpen, repairChapter, reloadBook: setRevision, recordBookOpen };
}
