import { useI18n } from '@/i18n';
import type { SheetFit } from './sheetGeometry';
import './DocumentSheet.css';

interface SheetControlsProps {
  fit: SheetFit;
  onFit: (fit: SheetFit) => void;
  zoom: number;
  onZoom: (zoom: number) => void;
  onTurn: (direction: 'prev' | 'next') => void;
  position: [number, number];
  atStart: boolean;
  atEnd: boolean;
}

export function SheetControls({
  fit,
  onFit,
  zoom,
  onZoom,
  onTurn,
  position,
  atStart,
  atEnd,
}: SheetControlsProps) {
  const { t } = useI18n();
  const [page, total] = position;
  return (
    <div class="document-sheet-controls">
      <button
        type="button"
        class="nav-btn"
        data-testid="document-prev-page"
        aria-label={t('documentLayout.prevPage')}
        disabled={atStart}
        onClick={() => onTurn('prev')}
      >
        ‹
      </button>
      <output
        data-testid="document-sheet-position"
        aria-label={t('documentLayout.sheetPosition', { page, total })}
      >
        {page} / {total}
      </output>
      <button
        type="button"
        class="nav-btn"
        data-testid="document-next-page"
        aria-label={t('documentLayout.nextPage')}
        disabled={atEnd}
        onClick={() => onTurn('next')}
      >
        ›
      </button>
      <button
        type="button"
        class="nav-btn"
        data-testid="document-fit-page"
        aria-pressed={fit === 'page' && zoom === 1}
        onClick={() => onFit('page')}
      >
        {t('pdf.fit')}
      </button>
      <button
        type="button"
        class="nav-btn"
        data-testid="document-fit-width"
        aria-pressed={fit === 'width' && zoom === 1}
        onClick={() => onFit('width')}
      >
        {t('pdf.width')}
      </button>
      <button
        type="button"
        class="nav-btn"
        data-testid="document-zoom-out"
        aria-label={t('pdf.out')}
        disabled={zoom === 1}
        onClick={() => onZoom(zoom - 0.5)}
      >
        −
      </button>
      <button
        type="button"
        class="nav-btn"
        data-testid="document-zoom-in"
        aria-label={t('pdf.in')}
        disabled={zoom === 3}
        onClick={() => onZoom(zoom + 0.5)}
      >
        +
      </button>
    </div>
  );
}
