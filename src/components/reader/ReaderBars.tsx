import { useEffect, useState } from 'preact/hooks';
import { useI18n } from '@/i18n';
import {
  type BookChapterMetrics,
  getChapterTickPercents,
  getVirtualPageNumber,
} from '@/reader/chapterMetrics';
import type { BookMetadata } from '@/types/book';

export function ChapterTickProgressBar({
  metrics,
  globalPercent,
  showTicks = true,
  onClick,
}: {
  metrics: BookChapterMetrics;
  globalPercent: number;
  showTicks?: boolean;
  onClick?: () => void;
}) {
  const ticks = showTicks ? getChapterTickPercents(metrics, 120) : [];
  const clamped = Math.max(0, Math.min(100, globalPercent));

  return (
    <div
      class="reader-progress-bar"
      data-testid="chapter-tick-progress-bar"
      role="progressbar"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(clamped * 100) / 100}
      onClick={onClick}
    >
      <div class="reader-progress-fill" style={{ width: `${clamped}%` }} />
      {ticks.map((pct, i) => (
        <span
          key={i}
          class="reader-progress-tick"
          style={{ left: `${pct}%` }}
          aria-hidden="true"
        />
      ))}
      <span class="reader-progress-dot" style={{ left: `${clamped}%` }} aria-hidden="true" />
    </div>
  );
}

function formatClockHHMM(date: Date): string {
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

function formatSyncTime(
  hasCloudSync: boolean,
  ts: number | null,
  isSyncing: boolean,
  syncError: string | undefined,
  t: (
    k: 'reader.syncLocalOnly' | 'reader.syncPending' | 'reader.syncInProgress' | 'reader.syncErrorShort'
  ) => string
): string {
  if (!hasCloudSync) return t('reader.syncLocalOnly');
  if (isSyncing) return t('reader.syncInProgress');
  if (ts) return formatClockHHMM(new Date(ts));
  if (syncError) return t('reader.syncErrorShort');
  return t('reader.syncPending');
}

export function ReaderStatusBar({
  book,
  metrics,
  globalPercent,
  hasCloudSync = false,
  lastSyncAt,
  isSyncing = false,
  syncError,
  onManualSync,
  onOpenJumpTo,
}: {
  book: BookMetadata;
  metrics: BookChapterMetrics;
  globalPercent: number;
  hasCloudSync?: boolean;
  lastSyncAt: number | null;
  isSyncing?: boolean;
  syncError?: string;
  onManualSync: () => void;
  onOpenJumpTo: () => void;
}) {
  const { t } = useI18n();
  const [clock, setClock] = useState(() => formatClockHHMM(new Date()));

  useEffect(() => {
    const id = window.setInterval(() => {
      setClock(formatClockHHMM(new Date()));
    }, 15000);
    return () => window.clearInterval(id);
  }, []);

  const currentPage = getVirtualPageNumber(metrics, globalPercent);
  const authorLabel = book.authors.join(', ') || t('reader.authorUnknown');
  const syncLabelValue = formatSyncTime(hasCloudSync, lastSyncAt, isSyncing, syncError, t);

  return (
    <footer class="reader-status-bar" data-testid="reader-status-bar">
      <button
        type="button"
        class="status-bar-btn status-progress-btn"
        data-testid="status-progress-btn"
        onClick={onOpenJumpTo}
      >
        {globalPercent.toFixed(2)}% {currentPage}/{metrics.totalVirtualPages}
      </button>

      <span class="status-book-meta" title={`${book.title} • ${authorLabel}`}>
        {book.title} • {authorLabel}
      </span>

      <div class="status-bar-right">
        <button
          type="button"
          class="status-bar-btn"
          data-testid="status-sync-btn"
          title={syncError || undefined}
          onClick={onManualSync}
        >
          {t('reader.syncStatus', { value: syncLabelValue })}
        </button>
        <span class="status-clock" data-testid="status-clock">
          {clock}
        </span>
      </div>
    </footer>
  );
}
