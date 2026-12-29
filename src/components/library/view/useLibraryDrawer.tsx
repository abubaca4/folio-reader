import { useEffect, useRef, useState } from 'preact/hooks';
import { lazyView } from '@/components/lazyView';
import { LibrarySideDrawer } from '@/components/library/LibrarySideDrawer';
import { saveZipCodepage } from '@/parsers/import/zipCodepage';
import type { LibraryOpen } from '../opening/useLibraryOpenIntent';
import type { useLocalBookImports } from '../opening/useLocalBookImports';
import type { useLibraryData } from '../recent/useLibraryData';
import type { useLibraryRoute } from './useLibraryRoute';
import type { useLibraryFeedback } from './useLibraryFeedback';
import { formatBookLookupHint, UncachedBookPromptModal } from './UncachedBookPromptModal';

const LazyCloudConnectionsModal = lazyView(() =>
  import('@/components/library/CloudConnectionsModal').then((m) => m.CloudConnectionsModal)
);

export function useLibraryDrawer({
  openMenuSeq,
  open,
  data,
  feedback,
  openSource,
  openDevice,
  importDevTestBook,
}: {
  openMenuSeq: number;
  open: LibraryOpen;
  data: ReturnType<typeof useLibraryData>;
  feedback: ReturnType<typeof useLibraryFeedback>;
  openSource: (sourceId: string) => void;
  openDevice: () => void;
  importDevTestBook: ReturnType<typeof useLocalBookImports>['importDevTestBook'];
}) {
  const { cancelOpen, zipCodepage, setZipCodepage } = open;
  const { refreshLibrary, devBooks } = data;
  const { isSyncingDrawer, handleManualLibrarySync, showToast } = feedback;
  const [connectionsOpen, setConnectionsOpen] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const prevMenuSeqRef = useRef(openMenuSeq);
  useEffect(() => {
    if (openMenuSeq !== prevMenuSeqRef.current) {
      prevMenuSeqRef.current = openMenuSeq;
      cancelOpen();
      setDrawerOpen((v) => !v);
    }
  }, [openMenuSeq, cancelOpen]);

  const openDrawer = () => {
    cancelOpen();
    setDrawerOpen(true);
  };
  const drawer = (
    <>
      <LibrarySideDrawer
        open={drawerOpen}
        zipCodepage={zipCodepage}
        devBooks={devBooks}
        syncing={isSyncingDrawer}
        onChangeZipCodepage={(nextCp) => {
          setZipCodepage(nextCp);
          saveZipCodepage(nextCp);
        }}
        onTriggerLocalFilePicker={openDevice}
        onOpenCloudSource={openSource}
        onOpenCloudConnections={() => setConnectionsOpen(true)}
        onImportDevBook={importDevTestBook}
        onSyncNow={() => {
          void handleManualLibrarySync();
        }}
        onClose={() => setDrawerOpen(false)}
      />

      {connectionsOpen && (
        <LazyCloudConnectionsModal
          open={connectionsOpen}
          onNotify={showToast}
          onClose={() => {
            setConnectionsOpen(false);
            void refreshLibrary();
          }}
        />
      )}
    </>
  );
  return { openDrawer, drawer };
}

export function LibraryUncachedBookPrompt({
  open,
  route,
}: {
  open: LibraryOpen;
  route: ReturnType<typeof useLibraryRoute>;
}) {
  const { cancelOpen, beginOpen, pickLocalFile, uncachedPromptState, setUncachedPromptState } =
    open;
  const { setCloudLookupHint, openCloudBrowserForSource } = route;
  if (!uncachedPromptState) return null;
  return (
    <UncachedBookPromptModal
      item={uncachedPromptState.item}
      sources={uncachedPromptState.sources}
      onOpenFromDevice={() => {
        pickLocalFile(beginOpen(), {
          item: uncachedPromptState.item,
          pinAfterImport: uncachedPromptState.pinAfterImport,
        });
      }}
      onOpenFromCloudSource={(sourceId) => {
        const hint = formatBookLookupHint(uncachedPromptState.item);
        setUncachedPromptState(null);
        setCloudLookupHint(hint);
        openCloudBrowserForSource(sourceId);
      }}
      onCancel={cancelOpen}
    />
  );
}
