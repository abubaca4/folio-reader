import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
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

export function useFolderDownload(
  provider: BookSourceProvider,
  relativePath: string,
  onClose: () => void,
  onRefresh?: () => void
) {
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

  const scan = useFolderScan(provider, relativePath);
  const { plan } = scan;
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
  return {
    ...scan,
    progress,
    result,
    doneButton,
    close,
    start,
    tooLarge,
    retry,
  };
}

function useFolderScan(provider: BookSourceProvider, relativePath: string) {
  const [includeSubfolders, setIncludeSubfolders] = useState(false);
  const [hasSubfolders, setHasSubfolders] = useState(false);
  const [plan, setPlan] = useState<Awaited<ReturnType<typeof scanFolder>> | null>(null);
  const [error, setError] = useState(false);
  const [scanAttempt, setScanAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    setPlan(null);
    setError(false);
    void (async () => {
      const next = await scanFolder(provider, relativePath, includeSubfolders, controller.signal);
      if (controller.signal.aborted) return;
      setHasSubfolders(next.hasSubfolders);
      setPlan(next);
    })().catch(() => {
      if (!controller.signal.aborted) setError(true);
    });
    return () => controller.abort();
  }, [provider, relativePath, includeSubfolders, scanAttempt]);

  return {
    includeSubfolders,
    hasSubfolders,
    plan,
    error,
    changeScope: (recursive: boolean) => {
      setPlan(null);
      setIncludeSubfolders(recursive);
    },
    retryScan: () => setScanAttempt((value) => value + 1),
  };
}
