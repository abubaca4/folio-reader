import { useI18n } from '@/i18n';
import { showBookOpenError } from '@/i18n/bookOpenError';
import type { ZipBookEntry } from '@/parsers';
import { importArchiveEntryFromOpfs } from '@/parsers/import/client';
import { navigateTo } from '@/router/hashRouter';
import type { LibraryOpen } from './useLibraryOpenIntent';
import type { useLocalBookImports } from './useLocalBookImports';

export function useArchiveBookOpening(
  open: LibraryOpen,
  refreshLibrary: () => Promise<void>,
  setCloudLookupHint: (hint: string | null) => void,
  handleIngestResult: ReturnType<typeof useLocalBookImports>['handleIngestResult']
) {
  const { t } = useI18n();
  const { archiveChoice, beginOpen, parsingProgress, setArchiveChoice, setErrorMsg, setBusyLabel } =
    open;
  const handlePickArchiveBook = async (entry: ZipBookEntry) => {
    if (!archiveChoice) return;
    const zipCodepage = archiveChoice.zipCodepage ?? 'auto';
    const intent = beginOpen(true);
    const onProgress = parsingProgress(intent, entry.fileName);
    onProgress({ stage: 'reading', percent: 0 });
    try {
      const result = archiveChoice.selectMember
        ? await archiveChoice.selectMember({ entry, signal: intent.signal, onProgress })
        : await importArchiveEntryFromOpfs({
            opfsKey: archiveChoice.opfsKey,
            relativePath: archiveChoice.archivePath,
            fileName: archiveChoice.archiveName,
            zipCodepage,
            archiveEntryIndex: entry.entryIndex,
            signal: intent.signal,
            onProgress,
          });
      if (!intent.current()) return;
      setArchiveChoice(null);
      if (archiveChoice.selectMember && result.kind === 'book') {
        await refreshLibrary();
        if (intent.current() && !archiveChoice.cacheOnly) {
          setCloudLookupHint(null);
          navigateTo({ name: 'reader', pathHash: result.metadata.pathHash });
        }
      } else {
        await handleIngestResult(intent, result, true, zipCodepage);
      }
    } catch (err) {
      if (intent.current()) showBookOpenError(err, t, setErrorMsg);
    } finally {
      if (intent.current()) setBusyLabel(null);
    }
  };
  return handlePickArchiveBook;
}
