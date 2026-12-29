import { useEffect, useState } from 'preact/hooks';
import { useI18n } from '@/i18n';
import { type BookChapterMetrics, getVirtualPageNumber } from '@/reader/chapterMetrics';

export interface JumpToModalProps {
  metrics: BookChapterMetrics;
  currentPercent: number;
  onJumpToPercent: (percent: number) => void;
  onJumpToPage: (pageOneBased: number) => void;
  onClose: () => void;
}

export function JumpToModal({
  metrics,
  currentPercent,
  onJumpToPercent,
  onJumpToPage,
  onClose,
}: JumpToModalProps) {
  const { t } = useI18n();
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [onClose]);

  const jump = useJumpForm({
    metrics,
    currentPercent,
    onJumpToPercent,
    onJumpToPage,
    onClose,
  });

  return (
    <div
      class="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={t('reader.jumpToTitle')}
      data-testid="jump-modal"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div class="modal-dialog card jump-modal-dialog">
        <div class="modal-header-row">
          <strong>{t('reader.jumpToTitle')}</strong>
          <button type="button" class="nav-btn" aria-label={t('common.close')} onClick={onClose}>
            ×
          </button>
        </div>

        <form class="jump-form" onSubmit={jump.applyJump}>
          <div class="jump-slider-wrap">
            <input
              type="range"
              min={0}
              max={100}
              step={0.1}
              value={jump.numericPct}
              class="jump-slider"
              data-testid="jump-slider"
              onInput={(e) => jump.handleSliderChange((e.target as HTMLInputElement).value)}
            />
          </div>

          <div class="jump-inputs-grid">
            <label class="jump-field">
              <span>{t('reader.jumpPercentLabel')}</span>
              <input
                type="number"
                min={0}
                max={100}
                step="any"
                class="text-input"
                data-testid="jump-percent-input"
                value={jump.percentVal}
                onInput={(e) => jump.handlePercentChange((e.target as HTMLInputElement).value)}
              />
            </label>

            <label class="jump-field">
              <span>{t('reader.jumpPageLabel', { total: metrics.totalVirtualPages })}</span>
              <input
                type="number"
                min={1}
                max={metrics.totalVirtualPages}
                step={1}
                class="text-input"
                data-testid="jump-page-input"
                value={jump.pageVal}
                onInput={(e) => jump.handlePageChange((e.target as HTMLInputElement).value)}
              />
            </label>
          </div>

          <div class="jump-actions">
            <button type="button" class="nav-btn" onClick={onClose}>
              {t('common.close')}
            </button>
            <button type="submit" class="primary-btn" data-testid="jump-apply-btn">
              {t('reader.jumpApply')}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

function useJumpForm({
  metrics,
  currentPercent,
  onJumpToPercent,
  onJumpToPage,
  onClose,
}: JumpToModalProps) {
  const [percentVal, setPercentVal] = useState(currentPercent.toFixed(2));
  const [pageVal, setPageVal] = useState(String(getVirtualPageNumber(metrics, currentPercent)));

  const handlePercentChange = (raw: string) => {
    setPercentVal(raw);
    const num = Number.parseFloat(raw);
    if (Number.isFinite(num)) {
      const clamped = Math.max(0, Math.min(100, num));
      setPageVal(String(getVirtualPageNumber(metrics, clamped)));
    }
  };

  const handlePageChange = (raw: string) => {
    setPageVal(raw);
    const num = Number.parseInt(raw, 10);
    if (Number.isFinite(num)) {
      const clampedPage = Math.max(1, Math.min(metrics.totalVirtualPages, num));
      const pct =
        metrics.totalVirtualPages <= 1
          ? 0
          : ((clampedPage - 1) / (metrics.totalVirtualPages - 1)) * 100;
      setPercentVal(pct.toFixed(2));
    }
  };

  const handleSliderChange = (raw: string) => {
    const pct = Math.max(0, Math.min(100, Number.parseFloat(raw) || 0));
    setPercentVal(pct.toFixed(2));
    setPageVal(String(getVirtualPageNumber(metrics, pct)));
  };

  const applyJump = (e: Event) => {
    e.preventDefault();
    const pageNum = Number.parseInt(pageVal, 10);
    const pctNum = Number.parseFloat(percentVal);
    if (Number.isFinite(pctNum)) {
      onJumpToPercent(Math.max(0, Math.min(100, pctNum)));
    } else if (Number.isFinite(pageNum)) {
      onJumpToPage(pageNum);
    }
    onClose();
  };

  const numericPct = Math.max(0, Math.min(100, Number.parseFloat(percentVal) || 0));
  return {
    percentVal,
    pageVal,
    applyJump,
    numericPct,
    handleSliderChange,
    handlePercentChange,
    handlePageChange,
  };
}
