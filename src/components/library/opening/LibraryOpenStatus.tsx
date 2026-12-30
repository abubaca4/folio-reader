import { bookOpenAccept } from '@/parsers/core/formats';
import { useI18n } from '@/i18n';
import type { ZipBookEntry } from '@/parsers';
import { formatBytes } from '@/utils/formatBytes';
import type { LibraryOpen } from './useLibraryOpenIntent';

export function LibraryFileInput({
  open,
  importLocalFiles,
}: {
  open: LibraryOpen;
  importLocalFiles: (files: FileList) => Promise<void>;
}) {
  const { fileInputRef, pickerRef, beginOpen, cancelOpen } = open;
  return (
    <input
      ref={fileInputRef}
      type="file"
      multiple
      accept={bookOpenAccept}
      class="sr-only"
      data-testid="file-input"
      onClick={() => {
        if (!pickerRef.current) pickerRef.current = { intent: beginOpen(), match: null };
      }}
      onCancel={() => {
        if (pickerRef.current?.intent.current()) cancelOpen();
      }}
      onChange={(e) => {
        const input = e.target as HTMLInputElement;
        if (input.files?.length) {
          void importLocalFiles(input.files);
          input.value = '';
        }
      }}
    />
  );
}

export function LibraryOpenStatus({
  open,
  handlePickArchiveBook,
}: {
  open: LibraryOpen;
  handlePickArchiveBook: (entry: ZipBookEntry) => Promise<void>;
}) {
  const { t } = useI18n();
  const { busyLabel, errorMsg, archiveChoice, cancelOpen, setPartialRefreshNonce } = open;
  return (
    <>
      {busyLabel && (
        <div
          class="status-banner"
          role="status"
          data-testid="parse-progress"
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: '8px',
          }}
        >
          <span>{busyLabel}</span>
          <button
            type="button"
            class="nav-btn"
            data-testid="cloud-download-cancel-btn"
            onClick={() => {
              cancelOpen();
              setPartialRefreshNonce((n) => n + 1);
            }}
          >
            {t('common.cancel')}
          </button>
        </div>
      )}

      {errorMsg && (
        <div class="error-banner" role="alert" data-testid="parse-error">
          {errorMsg}
        </div>
      )}

      {archiveChoice && (
        <section class="card" data-testid="archive-picker">
          <div class="library-header-row">
            <h2 style={{ margin: 0 }}>
              {t('library.archiveMultiTitle', { name: archiveChoice.archiveName })}
            </h2>
            <button type="button" class="nav-btn" onClick={cancelOpen}>
              {t('library.cancelArchive')}
            </button>
          </div>
          <ul class="book-list">
            {archiveChoice.entries.map((entry) => (
              <li
                key={entry.entryIndex}
                class="book-row book-row-clickable"
                onClick={() => {
                  void handlePickArchiveBook(entry);
                }}
              >
                <div class="book-row-info">
                  <div class="book-row-title">{entry.displayPath ?? entry.decodedPath}</div>
                  <div class="book-row-meta">
                    {entry.format.toUpperCase()} • {formatBytes(entry.uncompressedSize)}
                  </div>
                </div>
              </li>
            ))}
          </ul>
        </section>
      )}
    </>
  );
}
