import { useI18n } from '@/i18n';
import type { BookSourceProvider, CloudFileEntry } from '@/storage/providers';
import { formatBytes } from '@/utils/formatBytes';
import { useFolderDownload } from './download/useFolderDownload';

export function CloudFolderDownloadDialog({
  provider,
  folder,
  onClose,
  onRefresh,
}: {
  provider: BookSourceProvider;
  folder: CloudFileEntry;
  onClose: () => void;
  onRefresh?: () => void;
}) {
  const { t } = useI18n();
  const download = useFolderDownload(provider, folder.relativePath, onClose, onRefresh);
  const { close, hasSubfolders, progress, result } = download;
  return (
    <div
      class="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={t('library.folderDownload', { name: folder.name })}
      data-testid="cloud-folder-download-dialog"
      onClick={(event) => {
        if (event.target === event.currentTarget) close();
      }}
    >
      <div class="modal-dialog card confirm-modal-dialog">
        <div class="modal-header-row">
          <strong>{t('library.folderDownload', { name: folder.name })}</strong>
        </div>
        {!progress && !result && hasSubfolders && <DownloadScope download={download} />}
        <div aria-live="polite">
          <DownloadStatus download={download} />
        </div>
        <DownloadActions download={download} />
      </div>
    </div>
  );
}

type DownloadProps = { download: ReturnType<typeof useFolderDownload> };

function DownloadScope({ download }: DownloadProps) {
  const { t } = useI18n();
  const { includeSubfolders, changeScope } = download;
  return (
    <fieldset>
      <legend>{t('library.folderDownloadScope')}</legend>
      {[false, true].map((recursive) => (
        <label class="cloud-inline-control" key={String(recursive)}>
          <input
            type="radio"
            name="cloud-download-scope"
            checked={includeSubfolders === recursive}
            onChange={() => changeScope(recursive)}
          />
          {t(recursive ? 'library.folderDownloadNested' : 'library.folderDownloadDirect')}
        </label>
      ))}
    </fieldset>
  );
}

function DownloadStatus({ download }: DownloadProps) {
  const { t } = useI18n();
  const { progress, result, error, plan, tooLarge, hasSubfolders, includeSubfolders } = download;
  return (
    <>
      {progress ? (
        <p>{t('library.folderDownloadProgress', progress)}</p>
      ) : result ? (
        <>
          <p>
            {t('library.folderDownloadResult', {
              available: result.downloaded + result.cached,
              skipped: result.cached,
              failed: result.failed.length + result.remaining.length,
              manual: result.manual.length,
            })}
          </p>
          {result.stopped === 'quota' && <p>{t('library.folderDownloadNoSpace')}</p>}
          {result.stopped === 'cancelled' && <p>{t('library.folderDownloadCancelled')}</p>}
          {result.manual.length > 0 && (
            <ul>
              {result.manual.map((entry) => (
                <li key={entry.relativePath}>{entry.relativePath}</li>
              ))}
            </ul>
          )}
        </>
      ) : error ? (
        <p>{t('library.folderDownloadScanFailed')}</p>
      ) : plan ? (
        <>
          <p>
            {t('library.folderDownloadPlan', {
              count: plan.entries.length,
              bytes: formatBytes(plan.bytes),
              cached: plan.cached,
            })}
          </p>
          {plan.unknown > 0 && <p>{t('library.folderDownloadUnknown', { count: plan.unknown })}</p>}
          {tooLarge ? (
            <p>{t('library.folderDownloadNoSpace')}</p>
          ) : (
            plan.entries.length === 0 && (
              <p>
                {t(
                  hasSubfolders && !includeSubfolders
                    ? 'library.folderDownloadLookNested'
                    : 'library.folderDownloadEmpty'
                )}
              </p>
            )
          )}
        </>
      ) : (
        <p>{t('library.folderDownloadScanning')}</p>
      )}
    </>
  );
}

function DownloadActions({ download }: DownloadProps) {
  const { t } = useI18n();
  const { progress, result, error, plan, doneButton, close, start, tooLarge, retry, retryScan } =
    download;
  return (
    <div class="jump-actions">
      <button ref={doneButton} type="button" class="nav-btn" onClick={close}>
        {t(result ? 'common.close' : 'common.cancel')}
      </button>
      {error && (
        <button type="button" class="primary-btn" onClick={retryScan}>
          {t('library.folderDownloadRetry')}
        </button>
      )}
      {result && retry?.length ? (
        <button type="button" class="primary-btn" onClick={() => void start(retry)}>
          {t('library.folderDownloadRetry')}
        </button>
      ) : (
        !progress &&
        !result &&
        !error && (
          <button
            type="button"
            class="primary-btn"
            data-testid="cloud-folder-download-confirm"
            disabled={!plan?.entries.length || tooLarge}
            onClick={() => plan && void start(plan.entries)}
          >
            {t('library.folderDownloadStart')}
          </button>
        )
      )}
    </div>
  );
}
