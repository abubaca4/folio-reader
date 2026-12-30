import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import type { useArchiveChoice } from '@/components/archive/useArchiveChoice';
import type { t as translate } from '@/i18n';
import { showBookOpenError } from '@/i18n/bookOpenError';
import type { ZipBookEntry } from '@/parsers';
import { importArchiveEntryFromOpfs } from '@/parsers/import/client';
import { importSingleLocalFile, linkImportedLocalBook } from '@/parsers/import/localFile';
import { loadSavedZipCodepage } from '@/parsers/import/zipCodepage';
import { type AppRoute, navigateTo } from '@/router/hashRouter';

export function useGlobalDrop(
  routeName: AppRoute['name'],
  [globalArchiveChoice, setGlobalArchiveChoice]: ReturnType<typeof useArchiveChoice>,
  setHasCachedBook: (hasBook: boolean) => void,
  t: typeof translate
) {
  const [isGlobalDragging, setIsGlobalDragging] = useState(false);
  const [globalDropBusyLabel, setGlobalDropBusyLabel] = useState<string | null>(null);
  const [globalDropError, setGlobalDropError] = useState<string | null>(null);
  const handleGlobalDropFiles = useCallback(
    async (files: FileList | File[]) => {
      const list = Array.from(files);
      if (list.length === 0) return;
      const zipCodepage = loadSavedZipCodepage();
      setGlobalDropError(null);
      let lastOpenedPathHash: string | null = null;
      for (const file of list) {
        try {
          const res = await importSingleLocalFile({
            file,
            zipCodepage,
            onProgress: (prog) => {
              setGlobalDropBusyLabel(
                t('library.parsingProgress', { name: file.name, percent: prog.percent })
              );
            },
          });
          if (res.kind === 'archive-directory') {
            setGlobalArchiveChoice({ ...res.archive, zipCodepage });
          } else {
            lastOpenedPathHash = res.metadata.pathHash;
          }
        } catch (err) {
          showBookOpenError(err, t, setGlobalDropError);
        } finally {
          setGlobalDropBusyLabel(null);
        }
      }
      if (lastOpenedPathHash) {
        setHasCachedBook(true);
        navigateTo({ name: 'reader', pathHash: lastOpenedPathHash });
      }
    },
    [t, setGlobalArchiveChoice, setHasCachedBook]
  );
  const handlePickGlobalArchiveBook = async (entry: ZipBookEntry) => {
    if (!globalArchiveChoice) return;
    setGlobalDropError(null);
    try {
      const result = await importArchiveEntryFromOpfs({
        opfsKey: globalArchiveChoice.opfsKey,
        relativePath: globalArchiveChoice.archivePath,
        fileName: globalArchiveChoice.archiveName,
        zipCodepage: globalArchiveChoice.zipCodepage,
        archiveEntryIndex: entry.entryIndex,
        onProgress: (prog) => {
          setGlobalDropBusyLabel(
            t('library.parsingProgress', { name: entry.fileName, percent: prog.percent })
          );
        },
      });
      setGlobalArchiveChoice(null);
      if (result.kind === 'book') {
        const linked = await linkImportedLocalBook(result.metadata);
        setHasCachedBook(true);
        navigateTo({ name: 'reader', pathHash: linked.pathHash });
      }
    } catch (err) {
      showBookOpenError(err, t, setGlobalDropError);
    } finally {
      setGlobalDropBusyLabel(null);
    }
  };
  useGlobalDropTarget(routeName, handleGlobalDropFiles, setIsGlobalDragging);
  return {
    isGlobalDragging,
    globalDropBusyLabel,
    globalDropError,
    setGlobalDropError,
    globalArchiveChoice,
    setGlobalArchiveChoice,
    handlePickGlobalArchiveBook,
  };
}

function useGlobalDropTarget(
  routeName: AppRoute['name'],
  handleGlobalDropFiles: (files: FileList) => Promise<void>,
  setIsGlobalDragging: (dragging: boolean) => void
) {
  const dragDepthRef = useRef(0);
  const handleGlobalDropFilesRef = useRef(handleGlobalDropFiles);
  handleGlobalDropFilesRef.current = handleGlobalDropFiles;

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const enabled = routeName === 'library' || routeName === 'reader';
    dragDepthRef.current = 0;
    setIsGlobalDragging(false);
    if (!enabled) return;

    const isFileDrag = (e: DragEvent) =>
      Boolean(e.dataTransfer?.types && Array.from(e.dataTransfer.types).includes('Files'));

    const isInsideWritableCloudDropzone = (e: DragEvent) =>
      e.target instanceof Element &&
      Boolean(e.target.closest('[data-cloud-writable-dropzone="true"]'));

    const onDragEnter = (e: DragEvent) => {
      if (!isFileDrag(e)) return;
      if (isInsideWritableCloudDropzone(e)) {
        dragDepthRef.current = 0;
        setIsGlobalDragging(false);
        return;
      }
      e.preventDefault();
      dragDepthRef.current += 1;
      setIsGlobalDragging(true);
    };

    const onDragOver = (e: DragEvent) => {
      if (!isFileDrag(e)) return;
      if (isInsideWritableCloudDropzone(e)) {
        dragDepthRef.current = 0;
        setIsGlobalDragging(false);
        return;
      }
      e.preventDefault();
      if (e.dataTransfer) {
        e.dataTransfer.dropEffect = 'copy';
      }
      if (dragDepthRef.current === 0) {
        dragDepthRef.current = 1;
        setIsGlobalDragging(true);
      }
    };

    const onDragLeave = (e: DragEvent) => {
      if (!isFileDrag(e) && dragDepthRef.current === 0) return;
      if (isInsideWritableCloudDropzone(e)) return;
      dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
      if (dragDepthRef.current === 0) {
        setIsGlobalDragging(false);
      }
    };

    const onDrop = (e: DragEvent) => {
      if (isInsideWritableCloudDropzone(e)) {
        dragDepthRef.current = 0;
        setIsGlobalDragging(false);
        return;
      }
      const files = e.dataTransfer?.files;
      if (!files?.length && !isFileDrag(e)) return;
      e.preventDefault();
      dragDepthRef.current = 0;
      setIsGlobalDragging(false);
      if (files?.length) {
        void handleGlobalDropFilesRef.current(files);
      }
    };

    const onBlur = () => {
      dragDepthRef.current = 0;
      setIsGlobalDragging(false);
    };

    window.addEventListener('dragenter', onDragEnter);
    window.addEventListener('dragover', onDragOver);
    window.addEventListener('dragleave', onDragLeave);
    window.addEventListener('drop', onDrop);
    window.addEventListener('blur', onBlur);
    return () => {
      window.removeEventListener('dragenter', onDragEnter);
      window.removeEventListener('dragover', onDragOver);
      window.removeEventListener('dragleave', onDragLeave);
      window.removeEventListener('drop', onDrop);
      window.removeEventListener('blur', onBlur);
    };
  }, [routeName, setIsGlobalDragging]);
}
