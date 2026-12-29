import type { JSX } from 'preact';
import { useCallback, useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { useI18n } from '@/i18n';
import {
  type BookChapterMetrics,
  getChapterTickPercents,
  getVirtualPageNumber,
} from '@/reader/chapterMetrics';
import type { BookMetadata } from '@/types/book';
import type { ReaderLocationUpdate } from '@/types/reader';

export function formatReaderHeader(options: {
  useSheet: boolean;
  useBookTitle: boolean;
  book: BookMetadata;
  chapterTitle: string;
  chapterIndex: number;
  metrics: BookChapterMetrics;
  percent: number;
  paginated?: ReaderLocationUpdate | null;
}) {
  const { book, chapterTitle, chapterIndex, metrics, percent, paginated } = options;
  if (options.useSheet) return options.useBookTitle ? book.title : chapterTitle;
  if (options.useBookTitle) {
    return `[${getVirtualPageNumber(metrics, percent)}/${metrics.totalVirtualPages}] ${book.title}`;
  }
  if (paginated)
    return `[${paginated.pageInChapter}/${paginated.totalPagesInChapter}] ${chapterTitle}`;
  return `[${chapterIndex + 1}/${Math.max(1, book.chapterCount)}] ${chapterTitle}`;
}

const SEEK_DRAG_THRESHOLD_PX = 4;

function progressAtPointer(button: HTMLButtonElement, clientX: number): number {
  const { left, width } = button.getBoundingClientRect();
  return Math.max(0, Math.min(100, ((clientX - left) / Math.max(1, width)) * 100));
}

export function ChapterTickProgressBar({
  metrics,
  globalPercent,
  showTicks = true,
  onClick,
  onSeek,
}: {
  metrics: BookChapterMetrics;
  globalPercent: number;
  showTicks?: boolean;
  onClick?: () => void;
  onSeek?: (percent: number) => void;
}) {
  const { locale, t } = useI18n();
  const ticks = useMemo(
    () => (showTicks ? getChapterTickPercents(metrics, 120) : []),
    [metrics, showTicks]
  );
  const percentFormat = useMemo(
    () => new Intl.NumberFormat(locale, { style: 'percent', maximumFractionDigits: 1 }),
    [locale]
  );
  const clamped = Math.max(0, Math.min(100, globalPercent));

  const { barRef, previewPercent, canSeek, handlers } = useProgressSeek(onClick, onSeek);

  return (
    <button
      ref={barRef}
      type="button"
      class={`reader-progress-bar${canSeek ? ' reader-progress-seekable' : ''}`}
      data-testid="chapter-tick-progress-bar"
      aria-label={`${t('reader.jumpToTitle')} (${percentFormat.format(clamped / 100)})`}
      {...handlers}
    >
      <span class="reader-progress-fill" style={{ width: `${clamped}%` }} aria-hidden="true" />
      {ticks.map((pct, i) => (
        <span key={i} class="reader-progress-tick" style={{ left: `${pct}%` }} aria-hidden="true" />
      ))}
      <span
        class="reader-progress-dot"
        style={{ left: `${previewPercent ?? clamped}%` }}
        aria-hidden="true"
      />
      {previewPercent !== null && (
        <span
          class="reader-progress-preview"
          style={{ left: `clamp(28px, ${previewPercent}%, calc(100% - 28px))` }}
          aria-hidden="true"
        >
          {percentFormat.format(previewPercent / 100)}
        </span>
      )}
    </button>
  );
}

function useProgressSeek(onClick?: () => void, onSeek?: (percent: number) => void) {
  const barRef = useRef<HTMLButtonElement>(null);
  const gesture = useRef<{ id: number; startX: number; dragging: boolean } | null>(null);
  const suppressPointerClick = useRef(false);
  const [previewPercent, setPreviewPercent] = useState<number | null>(null);
  const endGesture = useCallback(() => {
    const active = gesture.current;
    if (!active) return;
    gesture.current = null;
    setPreviewPercent(null);
    const bar = barRef.current;
    if (bar?.hasPointerCapture?.(active.id)) bar.releasePointerCapture(active.id);
  }, []);

  const canSeek = Boolean(onSeek);
  useEffect(() => {
    if (!canSeek) {
      endGesture();
      return;
    }
    const onEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || !gesture.current?.dragging) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      endGesture();
    };
    window.addEventListener('keydown', onEscape, true);
    window.addEventListener('blur', endGesture);
    return () => {
      window.removeEventListener('keydown', onEscape, true);
      window.removeEventListener('blur', endGesture);
    };
  }, [canSeek, endGesture]);

  const handlers: JSX.IntrinsicElements['button'] = {
    onPointerDown: (event) => {
      if (!event.isPrimary || gesture.current) return;
      suppressPointerClick.current = false;
      if (!canSeek || event.button !== 0 || event.pointerType !== 'mouse') return;
      gesture.current = { id: event.pointerId, startX: event.clientX, dragging: false };
    },
    onPointerMove: (event) => {
      const active = gesture.current;
      if (!active || active.id !== event.pointerId) return;
      if (!active.dragging) {
        if (Math.abs(event.clientX - active.startX) < SEEK_DRAG_THRESHOLD_PX) return;
        active.dragging = true;
        suppressPointerClick.current = true;
        event.currentTarget.setPointerCapture?.(event.pointerId);
      }
      setPreviewPercent(progressAtPointer(event.currentTarget, event.clientX));
    },
    onPointerLeave: (event) => {
      if (gesture.current?.id === event.pointerId && !gesture.current.dragging) endGesture();
    },
    onPointerUp: (event) => {
      const active = gesture.current;
      if (!active || active.id !== event.pointerId || event.button !== 0) return;
      const target = active.dragging ? progressAtPointer(event.currentTarget, event.clientX) : null;
      endGesture();
      if (target !== null) onSeek?.(target);
    },
    onPointerCancel: (event) => {
      if (gesture.current?.id === event.pointerId) endGesture();
    },
    onLostPointerCapture: (event) => {
      if (gesture.current?.id === event.pointerId) endGesture();
    },
    onKeyDown: (event) => {
      if (event.key === ' ') event.stopPropagation();
    },
    onClick: (event) => {
      if (event.detail > 0 && suppressPointerClick.current) return;
      onClick?.();
    },
  };
  return { barRef, previewPercent, canSeek, handlers };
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
    k:
      | 'reader.syncLocalOnly'
      | 'reader.syncPending'
      | 'reader.syncInProgress'
      | 'reader.syncErrorShort'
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
  showVirtualPage = true,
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
  showVirtualPage?: boolean;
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
        {globalPercent.toFixed(2)}%
        {showVirtualPage && ` ${currentPage}/${metrics.totalVirtualPages}`}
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
