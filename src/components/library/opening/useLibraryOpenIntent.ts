import { useArchiveChoice } from '@/components/archive/useArchiveChoice';
import { useCallback, useRef, useState } from 'preact/hooks';
import { type UnifiedHistoryItem } from '@/components/library/recentHistory';
import { useI18n } from '@/i18n';
import type { ParseProgress } from '@/parsers';
import { loadSavedZipCodepage } from '@/parsers/import/zipCodepage';
import type { BookSourceProvider } from '@/storage/providers';
import type { ZipCodepage } from '@/types/book';

export type OpenIntent = { signal: AbortSignal; current: () => boolean };
export type LocalMatch = { item: UnifiedHistoryItem; pinAfterImport?: boolean };

export function useLibraryOpenIntent() {
  const { t } = useI18n();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [uncachedPromptState, setUncachedPromptState] = useState<{
    item: UnifiedHistoryItem;
    sources: BookSourceProvider[];
    pinAfterImport?: boolean;
  } | null>(null);
  const pickerRef = useRef<{ intent: OpenIntent; match: LocalMatch | null } | null>(null);
  const [zipCodepage, setZipCodepage] = useState<ZipCodepage>(() => loadSavedZipCodepage());
  const [busyLabel, setBusyLabel] = useState<string | null>(null);
  const [partialRefreshNonce, setPartialRefreshNonce] = useState(0);
  const activeOpen = useRef<{ controller: AbortController; hash: string } | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [archiveChoice, setArchiveChoice] = useArchiveChoice();

  const resetOpen = useCallback(
    (keepArchive: boolean) => {
      activeOpen.current?.controller.abort();
      activeOpen.current = null;
      pickerRef.current = null;
      setBusyLabel(null);
      setUncachedPromptState(null);
      if (!keepArchive) setArchiveChoice(null);
    },
    [setArchiveChoice]
  );
  const cancelOpen = useCallback(() => resetOpen(false), [resetOpen]);
  const cancelOpenIfRouteChanged = useCallback(() => {
    if (activeOpen.current && activeOpen.current.hash !== window.location.hash) cancelOpen();
  }, [cancelOpen]);
  const abortOpen = useCallback(() => activeOpen.current?.controller.abort(), []);

  const beginOpen = (keepArchive = false): OpenIntent => {
    resetOpen(keepArchive);
    const controller = new AbortController();
    const hash = window.location.hash;
    activeOpen.current = { controller, hash };
    setErrorMsg(null);
    return {
      signal: controller.signal,
      // location.hash changes before hashchange is dispatched or the view unmounts.
      current: () => !controller.signal.aborted && window.location.hash === hash,
    };
  };

  const pickLocalFile = (intent: OpenIntent, match: LocalMatch | null = null) => {
    pickerRef.current = { intent, match };
    fileInputRef.current?.click();
  };

  const parsingProgress = (intent: OpenIntent, name: string) => (prog: ParseProgress) => {
    if (intent.current())
      setBusyLabel(t('library.parsingProgress', { name, percent: prog.percent }));
  };

  return {
    cancelOpenIfRouteChanged,
    abortOpen,
    fileInputRef,
    pickerRef,
    zipCodepage,
    setZipCodepage,
    busyLabel,
    setBusyLabel,
    partialRefreshNonce,
    setPartialRefreshNonce,
    errorMsg,
    setErrorMsg,
    beginOpen,
    cancelOpen,
    pickLocalFile,
    archiveChoice,
    setArchiveChoice,
    uncachedPromptState,
    setUncachedPromptState,
    parsingProgress,
  };
}

export type LibraryOpen = ReturnType<typeof useLibraryOpenIntent>;
