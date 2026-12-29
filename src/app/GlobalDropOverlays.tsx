import { t } from '@/i18n';
import type { useGlobalDrop } from './useGlobalDrop';

export function GlobalDropOverlays({ drop }: { drop: ReturnType<typeof useGlobalDrop> }) {
  const {
    isGlobalDragging,
    globalDropBusyLabel,
    globalArchiveChoice,
    handlePickGlobalArchiveBook,
    setGlobalArchiveChoice,
  } = drop;
  return (
    <>
      {isGlobalDragging && (
        <div class="library-drop-overlay" data-testid="book-dropzone">
          <div class="library-drop-overlay-card card">
            <strong>{t('library.dropOverlayHint')}</strong>
          </div>
        </div>
      )}

      {globalDropBusyLabel && (
        <div class="library-drop-overlay" data-testid="global-drop-busy">
          <div class="library-drop-overlay-card card">
            <strong>{globalDropBusyLabel}</strong>
          </div>
        </div>
      )}

      {globalArchiveChoice && (
        <div
          class="modal-backdrop"
          role="dialog"
          aria-modal="true"
          data-testid="global-archive-picker"
        >
          <div class="modal-card modal-card-wide card">
            <h3 style={{ marginTop: 0 }}>
              {t('library.archiveMultiTitle', { name: globalArchiveChoice.archiveName })}
            </h3>
            <ul class="archive-entry-list">
              {globalArchiveChoice.entries.map((entry) => (
                <li key={entry.entryIndex} class="archive-entry-row">
                  <span>{entry.fileName}</span>
                  <button
                    type="button"
                    class="nav-btn"
                    onClick={() => void handlePickGlobalArchiveBook(entry)}
                  >
                    {t('library.openSelected')}
                  </button>
                </li>
              ))}
            </ul>
            <button type="button" class="nav-btn" onClick={() => setGlobalArchiveChoice(null)}>
              {t('library.cancelArchive')}
            </button>
          </div>
        </div>
      )}
    </>
  );
}
