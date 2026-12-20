import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import { useI18n } from '@/i18n';
import { loadSavedZipCodepage } from '@/parsers/import/zipCodepage';
import { getPlatform } from '@/platform';
import { useOverlayBackHandler } from '@/router/overlayHistory';
import { resolveSoftLimitBytes } from '@/storage/cacheManager';
import { listBooks } from '@/storage/db';
import type { BookSourceProvider, CloudFileEntry } from '@/storage/providers';
import { loadDeviceSettings } from '@/storage/settingsStore';
import { cacheCloudFolderBook, isCloudFolderBookCached } from '@/sync/cloudBookLoader';
import {
  downloadCloudFolderBooks,
  listCloudFolderBooks,
  type FolderDownloadResult,
} from '@/sync/cloudFolderDownload';
import { formatBytes } from '@/utils/formatBytes';

async function remainingCacheBytes() {
  const [estimate, books] = await Promise.all([getPlatform().estimateStorage(), listBooks()]);
  const cacheRemaining =
    resolveSoftLimitBytes(loadDeviceSettings().cacheLimitPreset, estimate.quota) -
    books.reduce((total, book) => total + book.fileSize, 0);
  const browserRemaining = estimate.quota > 0 ? estimate.quota - estimate.usage : Infinity;
  return Math.max(0, Math.min(cacheRemaining, browserRemaining));
}

async function scanFolder(
  provider: BookSourceProvider,
  path: string,
  includeSubfolders: boolean,
  signal: AbortSignal
) {
  const listing = await listCloudFolderBooks(provider, path, includeSubfolders, signal);
  let cached = 0;
  let bytes = 0;
  let unknown = 0;
  for (const entry of listing.entries) {
    signal.throwIfAborted();
    if (await isCloudFolderBookCached(provider, entry)) cached++;
    else if (entry.size > 0) bytes += entry.size;
    else unknown++;
  }
  const available = await remainingCacheBytes();
  if (!listing.validateAccount()) throw new DOMException('Cloud account changed', 'AbortError');
  return { ...listing, cached, bytes, unknown, available };
}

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
  const [includeSubfolders, setIncludeSubfolders] = useState(false);
  const [hasSubfolders, setHasSubfolders] = useState(false);
  const [plan, setPlan] = useState<Awaited<ReturnType<typeof scanFolder>> | null>(null);
  const [error, setError] = useState(false);
  const [scanAttempt, setScanAttempt] = useState(0);
  const [progress, setProgress] = useState<{ name: string; index: number; total: number } | null>(
    null
  );
  const [result, setResult] = useState<FolderDownloadResult | null>(null);
  const active = useRef<AbortController | null>(null);
  const doneButton = useRef<HTMLButtonElement>(null);
  const close = useCallback(() => {
    if (active.current) {
      active.current.abort();
      return;
    }
    onClose();
  }, [onClose]);
  useOverlayBackHandler(true, () => {
    active.current?.abort();
    onClose();
  });
  useEffect(() => {
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.stopImmediatePropagation();
      close();
    };
    window.addEventListener('keydown', escape, true);
    return () => window.removeEventListener('keydown', escape, true);
  }, [close]);
  useEffect(() => {
    const previous = document.activeElement;
    doneButton.current?.focus();
    return () => {
      active.current?.abort();
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus();
    };
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    setPlan(null);
    setError(false);
    void (async () => {
      const next = await scanFolder(
        provider,
        folder.relativePath,
        includeSubfolders,
        controller.signal
      );
      if (controller.signal.aborted) return;
      setHasSubfolders(next.hasSubfolders);
      setPlan(next);
    })().catch(() => {
      if (!controller.signal.aborted) setError(true);
    });
    return () => controller.abort();
  }, [provider, folder.relativePath, includeSubfolders, scanAttempt]);

  const start = async (entries: CloudFileEntry[]) => {
    if (active.current || !plan) return;
    const controller = new AbortController();
    active.current = controller;
    setResult(null);
    const zipCodepage = loadSavedZipCodepage();
    const validateAccount = () => {
      if (!plan.validateAccount()) controller.abort();
      return !controller.signal.aborted;
    };
    const next = await downloadCloudFolderBooks(
      entries,
      async (entry) =>
        cacheCloudFolderBook(
          provider,
          entry,
          zipCodepage,
          controller.signal,
          await remainingCacheBytes(),
          validateAccount
        ),
      (entry, index) => setProgress({ name: entry.name, index: index + 1, total: entries.length }),
      controller.signal
    );
    active.current = null;
    setProgress(null);
    setResult(next);
    onRefresh?.();
  };
  const tooLarge = Boolean(plan && plan.bytes > plan.available);
  const retry = result && [...result.failed, ...result.remaining];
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
        {!progress && !result && hasSubfolders && (
          <fieldset>
            <legend>{t('library.folderDownloadScope')}</legend>
            {[false, true].map((recursive) => (
              <label class="cloud-inline-control" key={String(recursive)}>
                <input
                  type="radio"
                  name="cloud-download-scope"
                  checked={includeSubfolders === recursive}
                  onChange={() => {
                    setPlan(null);
                    setIncludeSubfolders(recursive);
                  }}
                />
                {t(recursive ? 'library.folderDownloadNested' : 'library.folderDownloadDirect')}
              </label>
            ))}
          </fieldset>
        )}
        <div aria-live="polite">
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
              {plan.unknown > 0 && (
                <p>{t('library.folderDownloadUnknown', { count: plan.unknown })}</p>
              )}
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
        </div>
        <div class="jump-actions">
          <button ref={doneButton} type="button" class="nav-btn" onClick={close}>
            {t(result ? 'common.close' : 'common.cancel')}
          </button>
          {error && (
            <button
              type="button"
              class="primary-btn"
              onClick={() => setScanAttempt((value) => value + 1)}
            >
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
      </div>
    </div>
  );
}
