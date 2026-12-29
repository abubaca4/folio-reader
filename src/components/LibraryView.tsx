import { type ComponentChildren } from 'preact';
import { useState } from 'preact/hooks';
import { formatShortDate } from '@/utils/formatBytes';
import {
  LibraryFileInput,
  LibraryOpenStatus,
} from '@/components/library/opening/LibraryOpenStatus';
import { useArchiveBookOpening } from '@/components/library/opening/useArchiveBookOpening';
import { useCloudBookOpening } from '@/components/library/opening/useCloudBookOpening';
import { useLibraryOpenIntent } from '@/components/library/opening/useLibraryOpenIntent';
import { useLocalBookImports } from '@/components/library/opening/useLocalBookImports';
import { useOpenHistoryBook } from '@/components/library/opening/useOpenHistoryBook';
import { useLibraryData } from '@/components/library/recent/useLibraryData';
import { useRecentBatch } from '@/components/library/recent/useRecentBatch';
import { useRecentRowGestures } from '@/components/library/recent/useRecentRowGestures';
import { LibraryBookContent } from '@/components/library/view/LibraryBookContent';
import { ClearUnpinnedDialog, LibraryCacheBar } from '@/components/library/view/LibraryCacheBar';
import {
  LibraryUncachedBookPrompt,
  useLibraryDrawer,
} from '@/components/library/view/useLibraryDrawer';
import { useLibraryBookPanels } from '@/components/library/view/useLibraryBookPanels';
import { useLibraryFeedback } from '@/components/library/view/useLibraryFeedback';
import { useLibraryRoute } from '@/components/library/view/useLibraryRoute';

export { formatShortDate };

export interface LibraryViewProps {
  /** Incremented by parent App bottom-bar Menu button to toggle the Library Side Drawer */
  openMenuSeq?: number;
  /** True when rendered inside App shell that already renders bottom-bar Menu button */
  hasBottomMenuButton?: boolean;
  /** Publishes the one-step exit while an active cloud source is shown. */
  onCloudExitChange?: (exit: (() => void) | null) => void;
  children?: ComponentChildren;
}

export function LibraryView({
  openMenuSeq = 0,
  hasBottomMenuButton = false,
  onCloudExitChange,
}: LibraryViewProps) {
  const open = useLibraryOpenIntent();
  const data = useLibraryData();
  const route = useLibraryRoute(data.booksLoaded, open, onCloudExitChange);
  const { refreshLibrary, storageBreakdown } = data;
  const { setCloudLookupHint, openCloudBrowserForSource, cachedPath, activeCloudProvider } = route;
  const { beginOpen, pickLocalFile } = open;
  const feedback = useLibraryFeedback(refreshLibrary);
  const { showToast, toastMsg } = feedback;
  const { importLocalFiles, importDevTestBook, handleIngestResult } = useLocalBookImports(
    open,
    refreshLibrary
  );
  const handlePickArchiveBook = useArchiveBookOpening(
    open,
    refreshLibrary,
    setCloudLookupHint,
    handleIngestResult
  );
  const openCloudEntry = useCloudBookOpening(open, refreshLibrary, setCloudLookupHint, showToast);
  const historyOpening = useOpenHistoryBook(open, openCloudEntry, refreshLibrary, showToast);
  const { panels, setContextItem } = useLibraryBookPanels(data, cachedPath, open, historyOpening);
  const batch = useRecentBatch(data.historyItems, activeCloudProvider);
  const rowGestures = useRecentRowGestures();
  const [showClearConfirm, setShowClearConfirm] = useState(false);
  function openSource(sourceId: string) {
    setCloudLookupHint(null);
    openCloudBrowserForSource(sourceId);
  }
  function openDevice() {
    pickLocalFile(beginOpen());
  }

  const { openDrawer, drawer } = useLibraryDrawer({
    openMenuSeq,
    open,
    data,
    feedback,
    openSource,
    openDevice,
    importDevTestBook,
  });
  return (
    <div class="library-stack" data-testid="library-view">
      <LibraryFileInput open={open} importLocalFiles={importLocalFiles} />
      <LibraryCacheBar
        route={route}
        storageBreakdown={storageBreakdown}
        hasBottomMenuButton={hasBottomMenuButton}
        onOpenDrawer={openDrawer}
        onClear={() => setShowClearConfirm(true)}
      />
      <LibraryOpenStatus open={open} handlePickArchiveBook={handlePickArchiveBook} />
      <LibraryBookContent
        route={route}
        data={data}
        open={open}
        openCloudEntry={openCloudEntry}
        historyOpening={historyOpening}
        batch={batch}
        rowGestures={rowGestures}
        onActions={setContextItem}
        onCloudSource={openSource}
        onDevice={openDevice}
      />
      {showClearConfirm && storageBreakdown && (
        <ClearUnpinnedDialog
          storageBreakdown={storageBreakdown}
          onClose={() => setShowClearConfirm(false)}
          refreshLibrary={refreshLibrary}
        />
      )}
      {panels}
      {drawer}
      <LibraryUncachedBookPrompt open={open} route={route} />
      {toastMsg && (
        <div class="reader-toast" role="status" data-testid="library-toast">
          {toastMsg}
        </div>
      )}
    </div>
  );
}
