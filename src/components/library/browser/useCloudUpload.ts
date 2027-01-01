import type { BookMetadata } from '@/types/book';
import { transferCloudUploads } from '../cloudUpload';
import { useRef, useState } from 'preact/hooks';
import { useI18n } from '@/i18n';
import { BookParseError } from '@/parsers/import/bookParseError';
import { loadSavedZipCodepage } from '@/parsers/import/zipCodepage';
import {
  formatCloudError,
  isSupportedCloudBookFileName,
  joinRelativePosixPath,
  validateCloudEntryName,
} from '@/storage';
import { type BookSourceProvider, type CloudFileEntry } from '@/storage/providers';
import { getCloudSyncEngine, handleUploadedCloudBookFile, type ProgressIndexEntry } from '@/sync';
import type { Dispatch, StateUpdater } from 'preact/hooks';
import type { useCloudDirectory } from './useCloudDirectory';

type UploadOptions = {
  sourceProviderRef: { current: BookSourceProvider };
  directory: ReturnType<typeof useCloudDirectory>;
  cachedByRelativePath: Map<string, BookMetadata>;
  progressIndex: readonly ProgressIndexEntry[];
  onLibraryRefresh?: () => void;
  setCatalogStatusMsg: Dispatch<StateUpdater<string | null>>;
};
export function useCloudUpload({
  sourceProviderRef,
  directory,
  cachedByRelativePath,
  progressIndex,
  onLibraryRefresh,
  setCatalogStatusMsg,
}: UploadOptions) {
  const { t } = useI18n();
  const sourceProvider = sourceProviderRef.current;
  const canWrite = Boolean(sourceProvider.canWrite);
  const { currentPath, loadDirectory, setErrorMsg } = directory;
  const [uploadProgress, setUploadProgress] = useState<{
    index: number;
    total: number;
    fileName: string;
    percent: number;
  } | null>(null);
  const [isCloudDragging, setIsCloudDragging] = useState(false);
  const uploadFileInputRef = useRef<HTMLInputElement>(null);
  const uploadAbortRef = useRef<AbortController | null>(null);
  const cloudDropDepthRef = useRef(0);
  const handleUploadFiles = async (fileList: FileList | File[]) => {
    if (!canWrite || typeof sourceProvider.uploadFile !== 'function') return;
    const files = Array.from(fileList);
    if (files.length === 0) return;

    const account = sourceProvider.getAccountLabel?.();
    const isUploadAccount = () =>
      sourceProviderRef.current === sourceProvider &&
      sourceProvider.getAccountLabel?.() === account;
    uploadAbortRef.current?.abort();
    const controller = new AbortController();
    uploadAbortRef.current = controller;
    setErrorMsg(null);
    setCatalogStatusMsg(null);
    const { uploadedFiles, failures } = await transferCloudUploads({
      files,
      currentPath,
      upload: sourceProvider.uploadFile.bind(sourceProvider),
      signal: controller.signal,
      isUploadAccount,
      setUploadProgress,
      formatError: (error) => formatCloudError(error, t),
    });
    try {
      if (uploadedFiles.length > 0 && isUploadAccount()) {
        const refreshedEntries = await loadDirectory(currentPath, {
          explicitRefresh: true,
          historyMode: 'none',
        });

        await refreshUploadedBooks({
          sourceProvider,
          currentPath,
          uploadedFiles,
          refreshedEntries,
          cachedByRelativePath,
          progressIndex,
          isUploadAccount,
          failures,
          onLibraryRefresh,
          t,
        });
      }
      if (failures.length) setErrorMsg(failures.join('\n'));
      else if (uploadedFiles.length && !controller.signal.aborted) {
        setCatalogStatusMsg(t('library.uploadComplete', { count: uploadedFiles.length }));
      }
    } catch (err) {
      setErrorMsg([...failures, formatCloudError(err, t)].join('\n'));
    } finally {
      uploadAbortRef.current = null;
      setUploadProgress(null);
    }
  };

  const confirmation = useUploadConflictCheck({
    canWrite,
    sourceProvider,
    sourceProviderRef,
    directory,
    uploadAbortRef,
    handleUploadFiles,
  });

  return {
    uploadProgress,
    isCloudDragging,
    setIsCloudDragging,
    ...confirmation,
    uploadFileInputRef,
    uploadAbortRef,
    cloudDropDepthRef,
  };
}

async function refreshUploadedBooks({
  sourceProvider,
  currentPath,
  uploadedFiles,
  refreshedEntries,
  cachedByRelativePath,
  progressIndex,
  isUploadAccount,
  failures,
  onLibraryRefresh,
  t,
}: {
  sourceProvider: BookSourceProvider;
  currentPath: string;
  uploadedFiles: File[];
  refreshedEntries: CloudFileEntry[] | null;
  cachedByRelativePath: Map<string, BookMetadata>;
  progressIndex: readonly ProgressIndexEntry[];
  isUploadAccount: () => boolean;
  failures: string[];
  onLibraryRefresh?: () => void;
  t: ReturnType<typeof useI18n>['t'];
}) {
  let refreshedAnyHistoryOrCache = false;
  for (const uploadedFile of uploadedFiles) {
    const validName = validateCloudEntryName(uploadedFile.name);
    if (!validName || !isSupportedCloudBookFileName(validName)) continue;
    const relPath = joinRelativePosixPath(currentPath, validName);
    const existingCached = cachedByRelativePath.get(relPath.toLowerCase());

    const liveEntry: CloudFileEntry = refreshedEntries?.find(
      (item) => !item.isFolder && item.relativePath.toLowerCase() === relPath.toLowerCase()
    ) ?? {
      id: relPath,
      name: validName,
      relativePath: relPath,
      isFolder: false,
      size: uploadedFile.size,
      mtime: uploadedFile.lastModified || Date.now(),
    };
    const uploadOutcome = await handleUploadedCloudBookFile({
      sourceProvider,
      entry: liveEntry,
      file: uploadedFile,
      existingCachedMeta: existingCached,
      progressIndex,
      zipCodepage: loadSavedZipCodepage(),
      syncEngine: getCloudSyncEngine(),
      validateSource: isUploadAccount,
    }).catch((error: unknown) => {
      failures.push(
        error instanceof BookParseError
          ? t('library.unreadableUpload', { name: uploadedFile.name })
          : formatCloudError(error, t)
      );
      refreshedAnyHistoryOrCache = true;
      return null;
    });
    if (uploadOutcome?.updatedHistoryOrCache) {
      refreshedAnyHistoryOrCache = true;
    }
  }
  if (refreshedAnyHistoryOrCache) {
    onLibraryRefresh?.();
    // Uploads that matched reading history recalculated percent/anchor
    // and queued the book dirty; flush now so other devices see the
    // updated file + position without waiting for the periodic tick.
    void getCloudSyncEngine()?.flushIfDirty();
  }
}

type UploadConflict = { name: string; previousSize: number | null; incomingSize: number };

async function findUploadConflicts(
  files: File[],
  sourceProvider: BookSourceProvider,
  currentPath: string,
  isCurrent: () => boolean
): Promise<UploadConflict[] | null> {
  const batchSizes = new Map<string, number>();
  const conflicts: UploadConflict[] = [];
  for (const file of files) {
    const name = validateCloudEntryName(file.name);
    if (!name) continue;
    const key = name.toLowerCase();
    let previousSize: number | null | undefined = batchSizes.get(key);
    if (previousSize === undefined) {
      const entry = await sourceProvider.getFileMeta(joinRelativePosixPath(currentPath, name));
      if (!isCurrent()) return null;
      if (entry) previousSize = entry.isFolder ? null : entry.size;
    }
    if (previousSize !== undefined) {
      conflicts.push({ name, previousSize, incomingSize: file.size });
    }
    batchSizes.set(key, file.size);
  }
  return conflicts;
}

function useUploadConflictCheck({
  canWrite,
  sourceProvider,
  sourceProviderRef,
  directory,
  uploadAbortRef,
  handleUploadFiles,
}: {
  canWrite: boolean;
  sourceProvider: BookSourceProvider;
  sourceProviderRef: UploadOptions['sourceProviderRef'];
  directory: UploadOptions['directory'];
  uploadAbortRef: { current: AbortController | null };
  handleUploadFiles: (files: File[]) => Promise<void>;
}) {
  const { t } = useI18n();
  const { currentPath, setErrorMsg, loadSeqRef } = directory;
  const [uploadConfirmation, setUploadConfirmation] = useState<{
    files: File[];
    conflicts: UploadConflict[];
  } | null>(null);
  const uploadCheckRef = useRef(false);
  const requestUploadFiles = async (fileList: FileList | File[]) => {
    if (
      !canWrite ||
      !sourceProvider.uploadFile ||
      uploadCheckRef.current ||
      uploadAbortRef.current ||
      uploadConfirmation
    )
      return;
    const files = Array.from(fileList);
    if (files.length === 0) return;
    const sequence = loadSeqRef.current;
    const isCurrent = () =>
      sequence === loadSeqRef.current && sourceProvider === sourceProviderRef.current;
    uploadCheckRef.current = true;
    try {
      const conflicts = await findUploadConflicts(files, sourceProvider, currentPath, isCurrent);
      if (!conflicts || !isCurrent()) return;
      if (conflicts.length > 0) setUploadConfirmation({ files, conflicts });
      else void handleUploadFiles(files);
    } catch (error) {
      if (isCurrent()) setErrorMsg(formatCloudError(error, t));
    } finally {
      uploadCheckRef.current = false;
    }
  };

  function confirmUpload() {
    if (uploadAbortRef.current || !uploadConfirmation) return;
    setUploadConfirmation(null);
    void handleUploadFiles(uploadConfirmation.files);
  }
  return { requestUploadFiles, uploadConfirmation, setUploadConfirmation, confirmUpload };
}
