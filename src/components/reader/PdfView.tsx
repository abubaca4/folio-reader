import { mountDjvuText } from './djvuTextLayer';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import type {
  PDFDocumentProxy,
  PDFDocumentLoadingTask,
  PDFPageProxy,
  RenderTask,
} from 'pdfjs-dist';
import type { DjvuDocument, DjvuPage } from '@/parsers/djvuParser';
import { pageZoomLimits, sharpenPdf } from './pdfDetail';
import { useI18n } from '@/i18n';
import { getPlatform } from '@/platform';
import { openPdf } from '@/parsers/pdfParser';
import type { BookMetadata } from '@/types/book';
import type { ReaderLocationUpdate } from '@/types/reader';
import {
  forgetPdfPassword,
  pdfPasswordErrorCode,
  recallPdfPassword,
  rememberPdfPassword,
} from '@/parsers/pdfPassword';
import { renderPdfTextLayer } from './pdfTextLayer';
import './PdfView.css';
import './djvuTextLayer.css';

interface Props {
  book: BookMetadata;
  index: number;
  onPage: (index: number) => void;
  onLocationChange: (loc: ReaderLocationUpdate) => void;
}

const WHEEL_TURN_INTERVAL = 280;
const WHEEL_PAN_IDLE = 150;

// Keep a point in page coordinates under the pointer. A centered page can
// still have wide gutters, so scroll offsets alone cannot preserve the point.
export function pdfZoomAxis(pointer: number, fraction: number, page: number, viewport: number) {
  const offset = pointer - fraction * page;
  const free = viewport - page;
  return {
    before: Math.max(0, offset),
    after: Math.max(0, free - offset),
    scroll: Math.max(0, -offset),
  };
}

export function PdfView({ book, index, onPage, onLocationChange }: Props) {
  const { t } = useI18n();
  const viewport = useRef<HTMLDivElement>(null);
  const surface = useRef<HTMLDivElement>(null);
  const zoomPoint = useRef<{ x: number; y: number; u: number; v: number } | null>(null);
  const wheelGesture = useRef({ lastAt: -Infinity, lastTurnAt: -Infinity, panned: false });
  const [doc, setDoc] = useState<PDFDocumentProxy | DjvuDocument>();
  const [failed, setFailed] = useState(false);
  const [mode, setMode] = useState<'auto' | 'width' | number>('auto');
  const [limits, setLimits] = useState({ defaultZoom: 1, widthZoom: 1, maxZoom: 5 });
  const zoom =
    mode === 'auto'
      ? limits.defaultZoom
      : mode === 'width'
        ? limits.widthZoom
        : Math.min(mode, limits.maxZoom);
  const [size, setSize] = useState({ width: 0, height: 0 });
  const changeZoom = useCallback(
    (factor: number, atPointer = false) => {
      if (!atPointer) zoomPoint.current = null;
      setMode((previous) =>
        Math.max(
          1,
          Math.min(limits.maxZoom, (typeof previous === 'number' ? previous : zoom) * factor)
        )
      );
    },
    [limits.maxZoom, zoom]
  );

  useEffect(() => {
    let active = true;
    let task: PDFDocumentLoadingTask | undefined;
    let djvu: DjvuDocument | undefined;
    const promptAbort = new AbortController();
    void (async () => {
      const blob = book.opfsKey && (await getPlatform().fileStore.getFile(book.opfsKey));
      if (!blob) throw new Error('Missing document');
      if (!active) return;
      if (book.format === 'djvu') {
        const { openDjvu } = await import('@/parsers/djvuParser');
        if (!active) return;
        djvu = await openDjvu(blob);
        if (!active) return djvu.destroy();
        setDoc(djvu);
        return;
      }
      let password = recallPdfPassword(book.pathHash);
      let prompted = false;
      while (active) {
        task = await openPdf(blob, password);
        if (!active) return task.destroy();
        try {
          const pdf = await task.promise;
          if (!active) return;
          if (prompted && password !== undefined) rememberPdfPassword(book.pathHash, password);
          setDoc(pdf);
          return;
        } catch (error) {
          const code = pdfPasswordErrorCode(error);
          if (!active || !code) throw error;
          await task.destroy().catch(() => {});
          task = undefined;
          if (!active) return;
          if (code === 2 && !prompted) forgetPdfPassword(book.pathHash);
          const { promptPdfPassword } = await import('@/components/PdfPasswordDialog');
          password = await promptPdfPassword(
            { fileName: book.fileName, incorrect: code === 2 },
            promptAbort.signal
          );
          prompted = true;
        }
      }
    })().catch(() => {
      if (active) setFailed(true);
    });
    return () => {
      active = false;
      promptAbort.abort();
      djvu?.destroy();
      void task?.destroy().catch(() => {});
    };
  }, [book.opfsKey, book.contentHash, book.pathHash, book.format, book.fileName]);

  useLayoutEffect(() => {
    const el = viewport.current!;
    // Measure the space available at fit size. Scrollbars appearing during
    // zoom must not start a second render that recenters the page.
    const observer = new ResizeObserver(([entry]) => {
      // clientWidth can round up and introduce a horizontal scrollbar at
      // fractional OS scaling. The stable gutter is already excluded here.
      const width = Math.floor(entry?.contentRect.width ?? el.clientWidth);
      const height = Math.floor(el.getBoundingClientRect().height);
      setSize((old) => (old.width === width && old.height === height ? old : { width, height }));
    });
    observer.observe(el, { box: 'border-box' });
    return () => observer.disconnect();
  }, []);

  useLayoutEffect(() => {
    const el = viewport.current!;
    const wheel = (event: WheelEvent) => {
      let delta = event.deltaY;
      if (!Number.isFinite(delta) || delta === 0) return;
      if (event.ctrlKey || event.metaKey) {
        event.preventDefault();
        const page = surface.current?.firstElementChild?.getBoundingClientRect();
        if (
          page &&
          event.clientX >= page.left &&
          event.clientX <= page.right &&
          event.clientY >= page.top &&
          event.clientY <= page.bottom &&
          page.width &&
          page.height
        ) {
          const rect = el.getBoundingClientRect();
          zoomPoint.current = {
            x: event.clientX - rect.left,
            y: event.clientY - rect.top,
            u: (event.clientX - page.left) / page.width,
            v: (event.clientY - page.top) / page.height,
          };
        } else zoomPoint.current = null;
        changeZoom(delta < 0 ? 1.2 : 1 / 1.2, true);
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
  }, [index, book.chapterCount, onPage, changeZoom]);

  useLayoutEffect(() => {
    zoomPoint.current = null;
    surface.current!.replaceChildren();
    viewport.current!.scrollTo(0, 0);
  }, [index]);

  useEffect(() => {
    if (!doc || !size.width || !size.height) return;
    let active = true;
    let render: RenderTask | undefined;
    let disposeText: (() => void) | undefined;
    let disposeDetail: (() => void) | undefined;
    let page: PDFPageProxy | DjvuPage | undefined;
    setFailed(false);
    void (async () => {
      page = await doc.getPage(index + 1);
      if (!active) return;
      const base = 'getViewport' in page ? page.getViewport({ scale: 1 }) : page;
      const nextLimits = pageZoomLimits(base.width, base.height, size.width, size.height);
      setLimits(nextLimits);
      const level =
        mode === 'auto'
          ? nextLimits.defaultZoom
          : mode === 'width'
            ? nextLimits.widthZoom
            : Math.min(mode, nextLimits.maxZoom);
      const scale = nextLimits.fit * level;
      const width = Math.max(1, Math.floor(base.width * scale));
      const height = Math.max(1, Math.floor(base.height * scale));
      // Bound the bitmap on high-DPI phones and when zoomed in. CSS can
      // magnify beyond that resolution without an unbounded canvas allocation.
      const dpr = window.devicePixelRatio || 1;
      const detailed =
        'getViewport' in page &&
        (width * height * dpr * dpr > 6_000_000 || Math.max(width, height) * dpr > 8192);
      const density = Math.min(
        dpr,
        Math.sqrt((detailed ? 2_000_000 : 6_000_000) / (width * height)),
        8192 / Math.max(width, height)
      );
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.floor(width * density));
      canvas.height = Math.max(1, Math.floor(height * density));
      canvas.style.width = width + 'px';
      canvas.style.height = height + 'px';
      if ('getViewport' in page) {
        render = page.render({ canvas, viewport: page.getViewport({ scale: scale * density }) });
        await render.promise;
      } else {
        await page.render(canvas);
      }
      if (!active) return;
      const el = viewport.current!;
      const old = surface.current!.firstElementChild?.getBoundingClientRect();
      const point = zoomPoint.current;
      zoomPoint.current = null;
      const wrapper = document.createElement('div');
      wrapper.className = 'pdf-page';
      wrapper.append(canvas);
      surface.current!.replaceChildren(wrapper);
      if (old && level > 1 && point) {
        const x = pdfZoomAxis(point.x, point.u, width, el.clientWidth);
        const y = pdfZoomAxis(point.y, point.v, height, el.clientHeight);
        wrapper.style.margin = `${y.before}px ${x.after}px ${y.after}px ${x.before}px`;
        el.scrollTo(x.scroll, y.scroll);
      } else if (old && mode === 'width' && old.height <= el.clientHeight + 1) {
        el.scrollTo(0, 0);
      } else if (old) {
        const rect = el.getBoundingClientRect();
        const x = (rect.left + el.clientWidth / 2 - old.left) / old.width;
        const y = (rect.top + el.clientHeight / 2 - old.top) / old.height;
        el.scrollTo(x * width - el.clientWidth / 2, y * height - el.clientHeight / 2);
      }
      if ('getViewport' in page) {
        if (detailed) disposeDetail = sharpenPdf(el, wrapper, page, scale, width, height, density);
        disposeText = renderPdfTextLayer(wrapper, page, scale);
      } else {
        disposeText = mountDjvuText(wrapper, page);
      }
      const globalPercent = (100 * index) / Math.max(1, doc.numPages - 1);
      onLocationChange({
        chapterIndex: index,
        chapterTitle: `[${index + 1}/${doc.numPages}] ${book.title}`,
        chapterFraction: 0,
        globalPercent,
        pageInChapter: index + 1,
        totalPagesInChapter: doc.numPages,
        anchor: {
          chapterId: book.format + '-' + index,
          chapterIndex: index,
          blockIndex: 0,
          charOffset: 0,
          contextBefore: '',
          contextAfter: '',
          globalPercent,
          updatedAt: Date.now(),
        },
      });
    })().catch(() => {
      if (active) setFailed(true);
    });
    return () => {
      active = false;
      disposeText?.();
      disposeDetail?.();
      render?.cancel();
      page?.cleanup();
    };
  }, [doc, index, size, mode, onLocationChange, book.title, book.format]);

  return (
    <div class="pdf-reader" data-testid="pdf-reader">
      <div
        class="pdf-viewport"
        ref={viewport}
        onPointerDown={(event) => {
          const el = event.currentTarget;
          if (
            event.pointerType !== 'mouse' ||
            event.button !== 0 ||
            (event.target as Element).closest('span, br') ||
            (el.scrollWidth <= el.clientWidth && el.scrollHeight <= el.clientHeight)
          )
            return;
          if (
            event.clientX >= el.getBoundingClientRect().left + el.clientWidth ||
            event.clientY >= el.getBoundingClientRect().top + el.clientHeight
          )
            return;
          event.preventDefault();
          el.setPointerCapture(event.pointerId);
          el.classList.add('pdf-dragging');
        }}
        onPointerMove={(event) => {
          const el = event.currentTarget;
          if (event.pointerType === 'mouse' && el.hasPointerCapture(event.pointerId)) {
            el.scrollBy(-event.movementX, -event.movementY);
          }
        }}
        onLostPointerCapture={(event) => event.currentTarget.classList.remove('pdf-dragging')}
      >
        <div class="pdf-surface" ref={surface} data-loading={failed ? '' : t('common.loading')} />
      </div>
      {failed && (
        <div class="error-banner" role="alert">
          {t('library.unreadableBook', { name: book.fileName })}
        </div>
      )}
      <div class="pdf-controls">
        <button
          class="nav-btn"
          aria-label={t('settings.tapAction.prevPage')}
          disabled={index === 0}
          data-testid="pdf-prev"
          onClick={() => onPage(index - 1)}
        >
          ‹
        </button>
        <span>
          {index + 1} / {book.chapterCount}
        </span>
        <button
          class="nav-btn"
          aria-label={t('settings.tapAction.nextPage')}
          disabled={index + 1 >= book.chapterCount}
          data-testid="pdf-next"
          onClick={() => onPage(index + 1)}
        >
          ›
        </button>
        <button
          class="nav-btn"
          aria-label={t('pdf.out')}
          disabled={zoom <= 1}
          onClick={() => changeZoom(1 / 1.25)}
        >
          −
        </button>
        <button
          class="nav-btn"
          title={t('pdf.fit')}
          data-testid="pdf-fit"
          onClick={() => changeZoom(0)}
        >
          {zoom === 1 ? t('pdf.fit') : Math.round(zoom * 100) + '%'}
        </button>
        <button
          class="nav-btn"
          aria-label={t('pdf.in')}
          disabled={zoom >= limits.maxZoom}
          onClick={() => changeZoom(1.25)}
        >
          +
        </button>
        <button
          class="nav-btn"
          data-testid="pdf-width"
          aria-label={t('pdf.width')}
          title={t('pdf.width')}
          onClick={() => {
            zoomPoint.current = null;
            setMode('width');
          }}
        >
          <svg
            width="20"
            height="18"
            viewBox="0 0 20 18"
            aria-hidden="true"
            fill="none"
            stroke="currentColor"
            stroke-width="1.6"
          >
            <path d="M1 2v14M19 2v14M4 9h12M8 5l-4 4 4 4m4-8 4 4-4 4" />
          </svg>
        </button>
      </div>
    </div>
  );
}
