import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { useI18n } from '@/i18n';
import { hydrateChapterImages } from '@/reader/chapterLoader';
import { createExternalImageLoader } from '@/reader/externalImages/chapterImages';
import type { FootnoteRecord } from '@/types/book';

export interface FootnoteOverlayProps {
  footnote: { id: string; record: FootnoteRecord | null };
  onClose: () => void;
}

export function FootnoteOverlay({ footnote, onClose }: FootnoteOverlayProps) {
  const { t } = useI18n();
  const bodyRef = useRef<HTMLDivElement>(null);
  const [scrollStats, setScrollStats] = useState({ page: 1, totalPages: 1, percent: 100 });

  useFootnoteKeys(bodyRef, onClose);

  const measureScroll = useCallback(() => {
    const el = bodyRef.current;
    if (!el) return;
    const ch = Math.max(1, el.clientHeight);
    const sh = Math.max(ch, el.scrollHeight);
    const maxScroll = Math.max(0, sh - ch);
    if (maxScroll <= 2) {
      setScrollStats({ page: 1, totalPages: 1, percent: 100 });
      return;
    }
    const totalPages = Math.max(1, Math.ceil(sh / ch));
    const ratio = Math.max(0, Math.min(1, el.scrollTop / maxScroll));
    const page = Math.min(totalPages, Math.floor(ratio * (totalPages - 1)) + 1);
    const percent = Math.round(ratio * 100);
    setScrollStats({ page, totalPages, percent });
  }, []);

  useFootnoteMeasurement(bodyRef, footnote, measureScroll);

  return (
    <div
      class="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={t('reader.footnotes')}
      data-testid="footnote-modal"
      onWheel={(e) => e.stopPropagation()}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div class="modal-dialog card footnote-modal-dialog">
        <div class="modal-header-row">
          <div class="modal-title-group">
            <strong>{footnote.record?.title || t('reader.footnotes')}</strong>
            <span class="muted footnote-counter" data-testid="footnote-scroll-counter">
              {scrollStats.totalPages > 1
                ? `${scrollStats.page}/${scrollStats.totalPages} (${scrollStats.percent}%)`
                : '1/1'}
            </span>
          </div>
          <button
            type="button"
            class="nav-btn"
            data-testid="footnote-close-btn"
            aria-label={t('reader.footnoteClose')}
            onClick={onClose}
          >
            ×
          </button>
        </div>
        <div
          ref={bodyRef}
          class="footnote-modal-body"
          data-testid="footnote-modal-body"
          tabIndex={-1}
          onScroll={measureScroll}
        >
          {footnote.record ? (
            <div dangerouslySetInnerHTML={{ __html: footnote.record.html }} />
          ) : (
            <p>{t('reader.footnoteNotFound', { id: footnote.id })}</p>
          )}
        </div>
      </div>
    </div>
  );
}

function useFootnoteMeasurement(
  bodyRef: { current: HTMLDivElement | null },
  footnote: FootnoteOverlayProps['footnote'],
  measureScroll: () => void
) {
  useEffect(() => {
    const el = bodyRef.current;
    if (!el) return;
    measureScroll();
    const id = requestAnimationFrame(measureScroll);
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(measureScroll) : null;
    ro?.observe(el);
    const disposeImages = footnote.record
      ? hydrateChapterImages(el, footnote.record.pathHash, measureScroll)
      : undefined;
    const disposeExternal = footnote.record
      ? createExternalImageLoader()?.(el, (marker, reveal) => {
          if (marker.getBoundingClientRect().bottom <= el.getBoundingClientRect().top) {
            const height = el.scrollHeight;
            const scroll = el.scrollTop;
            reveal();
            el.scrollTop = scroll + el.scrollHeight - height;
          } else {
            reveal();
          }
          measureScroll();
        })
      : undefined;
    return () => {
      disposeExternal?.();
      disposeImages?.();
      cancelAnimationFrame(id);
      ro?.disconnect();
    };
  }, [bodyRef, footnote, measureScroll]);
}

function useFootnoteKeys(bodyRef: { current: HTMLDivElement | null }, onClose: () => void) {
  useLayoutEffect(() => {
    bodyRef.current?.focus({ preventScroll: true });
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onClose();
        return;
      }
      const el = bodyRef.current;
      if (!el) return;
      const pageStep = Math.max(80, Math.round(el.clientHeight * 0.85));
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        e.stopPropagation();
        el.scrollTop += 48;
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        e.stopPropagation();
        el.scrollTop -= 48;
      } else if (e.key === 'PageDown' || (e.key === ' ' && !e.shiftKey)) {
        e.preventDefault();
        e.stopPropagation();
        el.scrollTop += pageStep;
      } else if (e.key === 'PageUp' || (e.key === ' ' && e.shiftKey)) {
        e.preventDefault();
        e.stopPropagation();
        el.scrollTop -= pageStep;
      } else if (e.key === 'Home') {
        e.preventDefault();
        e.stopPropagation();
        el.scrollTop = 0;
      } else if (e.key === 'End') {
        e.preventDefault();
        e.stopPropagation();
        el.scrollTop = el.scrollHeight;
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [bodyRef, onClose]);
}
