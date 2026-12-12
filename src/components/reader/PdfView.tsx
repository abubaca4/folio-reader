import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import type { PDFDocumentProxy, PDFDocumentLoadingTask, RenderTask } from 'pdfjs-dist';
import { useI18n } from '@/i18n';
import { getPlatform } from '@/platform';
import type { BookMetadata } from '@/types/book';
import type { ReaderLocationUpdate } from '@/types/reader';
import './PdfView.css';

interface Props {
  book: BookMetadata;
  index: number;
  onPage: (index: number) => void;
  onLocationChange: (loc: ReaderLocationUpdate) => void;
}

const WHEEL_TURN_INTERVAL = 280;
const WHEEL_PAN_IDLE = 150;

export function PdfView({ book, index, onPage, onLocationChange }: Props) {
  const { t } = useI18n();
  const viewport = useRef<HTMLDivElement>(null);
  const surface = useRef<HTMLDivElement>(null);
  const wheelGesture = useRef({ lastAt: -Infinity, lastTurnAt: -Infinity, panned: false });
  const [doc, setDoc] = useState<PDFDocumentProxy>();
  const [failed, setFailed] = useState(false);
  const [zoom, setZoom] = useState(1);
  const [size, setSize] = useState({ width: 0, height: 0 });
  const changeZoom = (factor: number) => setZoom(z => Math.max(1, Math.min(5, z * factor)));

  useEffect(() => {
    let active = true;
    let task: PDFDocumentLoadingTask | undefined;
    void (async () => {
      const blob = book.opfsKey && await getPlatform().fileStore.getFile(book.opfsKey);
      if (!blob) throw new Error('Missing PDF');
      const { openPdf } = await import('@/parsers/pdfParser');
      if (!active) return;
      task = await openPdf(blob);
      if (!active) return task.destroy();
      const pdf = await task.promise;
      if (active) setDoc(pdf);
    })().catch(() => { if (active) setFailed(true); });
    return () => {
      active = false;
      void task?.destroy().catch(() => {});
    };
  }, [book.opfsKey, book.contentHash]);

  useLayoutEffect(() => {
    const el = viewport.current!;
    const observer = new ResizeObserver(() => setSize({ width: el.clientWidth, height: el.clientHeight }));
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  useLayoutEffect(() => {
    const el = viewport.current!;
    const wheel = (event: WheelEvent) => {
      let delta = event.deltaY;
      if (!Number.isFinite(delta) || delta === 0) return;
      if (event.ctrlKey || event.metaKey) {
        event.preventDefault();
        changeZoom(delta < 0 ? 1.2 : 1 / 1.2);
        return;
      }
      if (event.shiftKey || event.altKey || Math.abs(event.deltaX) > Math.abs(delta) * 1.5) return;

      const now = Date.now();
      const gesture = wheelGesture.current;
      if (now - gesture.lastAt >= WHEEL_PAN_IDLE) gesture.panned = false;
      gesture.lastAt = now;
      const down = delta > 0;
      const maxScrollTop = el.scrollHeight - el.clientHeight;
      if (down ? el.scrollTop < maxScrollTop - 1 : el.scrollTop > 1) {
        gesture.panned = true;
        return;
      }

      if (event.deltaMode === 1) delta *= 16;
      else if (event.deltaMode === 2) delta *= 400;
      if (Math.abs(delta) < 18) return;

      event.preventDefault();
      // Finish the current pan gesture before turning from the page edge.
      if (gesture.panned || now - gesture.lastTurnAt < WHEEL_TURN_INTERVAL) return;
      const next = index + (down ? 1 : -1);
      if (next < 0 || next >= book.chapterCount) return;
      gesture.lastTurnAt = now;
      onPage(next);
    };
    el.addEventListener('wheel', wheel, { passive: false });
    return () => el.removeEventListener('wheel', wheel);
  }, [index, book.chapterCount, onPage]);

  useLayoutEffect(() => {
    surface.current!.replaceChildren();
    viewport.current!.scrollTo(0, 0);
  }, [index]);

  useEffect(() => {
    if (!doc || !size.width || !size.height) return;
    let active = true;
    let render: RenderTask | undefined;
    let page: Awaited<ReturnType<PDFDocumentProxy['getPage']>> | undefined;
    setFailed(false);
    void (async () => {
      page = await doc.getPage(index + 1);
      if (!active) return;
      const base = page.getViewport({ scale: 1 });
      const fit = Math.min(size.width / base.width, size.height / base.height);
      const scale = fit * zoom;
      const width = Math.max(1, Math.floor(base.width * scale));
      const height = Math.max(1, Math.floor(base.height * scale));
      // Bound the bitmap on high-DPI phones and when zoomed in. CSS can
      // magnify beyond that resolution without an unbounded canvas allocation.
      const density = Math.min(window.devicePixelRatio || 1, Math.sqrt(6_000_000 / (width * height)),
        8192 / Math.max(width, height));
      const view = page.getViewport({ scale: scale * density });
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.floor(view.width));
      canvas.height = Math.max(1, Math.floor(view.height));
      canvas.style.width = width + 'px';
      canvas.style.height = height + 'px';
      render = page.render({ canvas, viewport: view });
      await render.promise;
      if (!active) return;
      const el = viewport.current!;
      const x = (el.scrollLeft + el.clientWidth / 2) / el.scrollWidth;
      const y = (el.scrollTop + el.clientHeight / 2) / el.scrollHeight;
      const old = surface.current!.firstElementChild;
      surface.current!.replaceChildren(canvas);
      if (old) el.scrollTo(x * el.scrollWidth - el.clientWidth / 2, y * el.scrollHeight - el.clientHeight / 2);
      const globalPercent = 100 * index / Math.max(1, doc.numPages - 1);
      onLocationChange({
        chapterIndex: index, chapterTitle: `[${index + 1}/${doc.numPages}] ${book.title}`, chapterFraction: 0, globalPercent,
        pageInChapter: index + 1, totalPagesInChapter: doc.numPages,
        anchor: {
          chapterId: 'pdf-' + index, chapterIndex: index, blockIndex: 0, charOffset: 0,
          contextBefore: '', contextAfter: '', globalPercent, updatedAt: Date.now(),
        },
      });
    })().catch(() => { if (active) setFailed(true); });
    return () => {
      active = false;
      render?.cancel();
      page?.cleanup();
    };
  }, [doc, index, size, zoom, onLocationChange, book.title]);

  return (
    <div class="pdf-reader" data-testid="pdf-reader">
      <div class="pdf-viewport" ref={viewport}>
        <div class="pdf-surface" ref={surface} data-loading={failed ? '' : t('common.loading')} />
      </div>
      {failed && <div class="error-banner" role="alert">{t('library.unreadableBook', { name: book.fileName })}</div>}
      <div class="pdf-controls">
        <button class="nav-btn" aria-label={t('settings.tapAction.prevPage')} disabled={index === 0}
          data-testid="pdf-prev" onClick={() => onPage(index - 1)}>‹</button>
        <span>{index + 1} / {book.chapterCount}</span>
        <button class="nav-btn" aria-label={t('settings.tapAction.nextPage')} disabled={index + 1 >= book.chapterCount}
          data-testid="pdf-next" onClick={() => onPage(index + 1)}>›</button>
        <button class="nav-btn" aria-label={t('pdf.out')} disabled={zoom <= 1} onClick={() => changeZoom(1 / 1.25)}>−</button>
        <button class="nav-btn" title={t('pdf.fit')} data-testid="pdf-fit" onClick={() => setZoom(1)}>
          {zoom === 1 ? t('pdf.fit') : Math.round(zoom * 100) + '%'}
        </button>
        <button class="nav-btn" aria-label={t('pdf.in')} disabled={zoom >= 5} onClick={() => changeZoom(1.25)}>+</button>
      </div>
    </div>
  );
}
