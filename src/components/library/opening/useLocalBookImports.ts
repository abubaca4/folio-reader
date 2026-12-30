import { type DevTestBookItem } from '@/components/library/LibrarySideDrawer';
import { useI18n } from '@/i18n';
import { showBookOpenError } from '@/i18n/bookOpenError';
import type { IngestResult } from '@/parsers';
import { linkImportedLocalBook } from '@/parsers/import/localFile';
import { importBookStream } from '@/parsers/import/client';
import { loadSavedZipCodepage } from '@/parsers/import/zipCodepage';
import { navigateTo } from '@/router/hashRouter';
import type { ZipCodepage } from '@/types/book';
import type { LibraryOpen, LocalMatch, OpenIntent } from './useLibraryOpenIntent';

export function useLocalBookImports(open: LibraryOpen, refreshLibrary: () => Promise<void>) {
  const { t } = useI18n();
  const { setArchiveChoice, parsingProgress, pickerRef, setErrorMsg, setBusyLabel, beginOpen } =
    open;
  const handleIngestResult = async (
    intent: OpenIntent,
    result: IngestResult,
    autoOpen: boolean,
    zipCodepage: ZipCodepage,
    promptMatch: LocalMatch | null = null
  ) => {
    if (!intent.current()) return;
    if (result.kind === 'archive-directory') {
      setArchiveChoice({
        opfsKey: result.opfsKey,
        archivePath: result.archivePath,
        archiveName: result.archiveName,
        entries: result.entries,
        zipCodepage,
      });
      return;
    }
    const linkedMeta = await linkImportedLocalBook(result.metadata, promptMatch);
    if (!intent.current()) return;
    await refreshLibrary();
    if (intent.current() && autoOpen && !promptMatch?.pinAfterImport) {
      navigateTo({ name: 'reader', pathHash: linkedMeta.pathHash });
    }
  };

  const importLocalFiles = async (fileList: FileList) => {
    const picker = pickerRef.current;
    pickerRef.current = null;
    if (!picker) return;
    const { intent, match } = picker;
    const files = Array.from(fileList);
    const zipCodepage = loadSavedZipCodepage();
    for (let i = 0; i < files.length; i++) {
      if (!intent.current()) return;
      const file = files[i]!;
      try {
        const onProgress = parsingProgress(intent, file.name);
        onProgress({ stage: 'reading', percent: 0 });
        const result = await importBookStream({
          relativePath: `local/${file.name}`,
          fileName: file.name,
          stream: file.stream(),
          signal: intent.signal,
          totalSizeHint: file.size,
          zipCodepage,
          onProgress,
        });
        await handleIngestResult(
          intent,
          result,
          files.length === 1,
          zipCodepage,
          i === 0 ? match : null
        );
      } catch (err) {
        if (intent.current() && showBookOpenError(err, t, setErrorMsg)) {
          await refreshLibrary();
        }
      } finally {
        if (intent.current()) setBusyLabel(null);
      }
    }
  };

  const importDevTestBook = __DEV_TEST_BOOKS__
    ? async (entry: DevTestBookItem) => {
        const intent = beginOpen();
        const zipCodepage = loadSavedZipCodepage();
        try {
          const onProgress = parsingProgress(intent, entry.name);
          onProgress({ stage: 'reading', percent: 0 });
          const res = await fetch(`./__dev-test-books/${encodeURIComponent(entry.name)}`, {
            signal: intent.signal,
          });
          if (!intent.current()) return;
          if (!res.ok || !res.body) {
            throw new Error(`HTTP ${res.status}`);
          }
          const result = await importBookStream({
            relativePath: `test-books/${entry.name}`,
            fileName: entry.name,
            stream: res.body,
            signal: intent.signal,
            totalSizeHint: entry.size,
            zipCodepage,
            onProgress,
          });
          await handleIngestResult(intent, result, true, zipCodepage);
        } catch (err) {
          if (intent.current()) showBookOpenError(err, t, setErrorMsg);
        } finally {
          if (intent.current()) setBusyLabel(null);
        }
      }
    : undefined;
  return { handleIngestResult, importLocalFiles, importDevTestBook };
}
