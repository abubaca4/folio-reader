import type { BookSourceProvider } from '@/storage/providers';

export async function transferCloudUploads({
  files,
  currentPath,
  upload,
  signal,
  isUploadAccount,
  setUploadProgress,
  formatError,
}: {
  files: readonly File[];
  currentPath: string;
  upload: NonNullable<BookSourceProvider['uploadFile']>;
  signal: AbortSignal;
  isUploadAccount: () => boolean;
  setUploadProgress: (progress: {
    index: number;
    total: number;
    fileName: string;
    percent: number;
  }) => void;
  formatError: (error: unknown) => string;
}) {
  const uploadedFiles: File[] = [];
  const failures: string[] = [];

  try {
    for (let i = 0; i < files.length; i++) {
      const file = files[i]!;
      if (signal.aborted || !isUploadAccount()) break;
      setUploadProgress({
        index: i + 1,
        total: files.length,
        fileName: file.name,
        percent: 0,
      });
      await upload(
        currentPath,
        file,
        (loaded, total) => {
          const pct = total > 0 ? Math.min(100, Math.round((loaded / total) * 100)) : 100;
          setUploadProgress({
            index: i + 1,
            total: files.length,
            fileName: file.name,
            percent: pct,
          });
        },
        signal
      ).catch((error: unknown) => {
        if (!signal.aborted) failures.push(formatError(error));
        throw error;
      });
      uploadedFiles.push(file);
    }
  } catch {
    // A later transfer can fail or be cancelled after earlier files were replaced.
  }

  return { uploadedFiles, failures };
}
