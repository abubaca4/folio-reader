import type { JSX } from 'preact';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import type { PDFDocumentProxy } from 'pdfjs-dist';
import type { DjvuDocument } from '@/parsers/fixedPage/djvuSource';
import { useI18n } from '@/i18n';
import { getPlatform } from '@/platform';
import { openPdfSession } from '@/parsers/fixedPage/pdfSession';
import type { BookMetadata } from '@/types/book';
import type { ReaderLocationUpdate } from '@/types/reader';
import { forgetPdfPassword, recallPdfPassword, rememberPdfPassword } from '@/parsers/pdfPassword';
import { useFixedPageWheel } from './fixedPages/useFixedPageWheel';
import {
  type PageZoomMode,
  type ZoomPoint,
  useFixedPageRender,
} from './fixedPages/useFixedPageRender';
import './PdfView.css';
import './djvuTextLayer.css';

interface Props {
  book: BookMetadata;
  index: number;
  onPage: (index: number) => void;
  onLocationChange: (loc: ReaderLocationUpdate) => void;
}

export { pdfZoomAxis } from './fixedPages/useFixedPageRender';

export function PdfView({ book, index, onPage, onLocationChange }: Props) {
  const { t } = useI18n();
  const viewport = useRef<HTMLDivElement>(null);
  const surface = useRef<HTMLDivElement>(null);
  const zoomPoint = useRef<ZoomPoint | null>(null);
  const [failed, setFailed] = useState(false);
  const [mode, setMode] = useState<PageZoomMode>('auto');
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

  const doc = useFixedPageDocument(book, setFailed);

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

  useFixedPageWheel({
    viewport,
    surface,
    zoomPoint,
    index,
    chapterCount: book.chapterCount,
    onPage,
    changeZoom,
  });

  useLayoutEffect(() => {
    zoomPoint.current = null;
    surface.current!.replaceChildren();
    viewport.current!.scrollTo(0, 0);
  }, [index]);

  useFixedPageRender({
    doc,
    index,
    size,
    mode,
    viewport,
    surface,
    zoomPoint,
    setLimits,
    setFailed,
    title: book.title,
    format: book.format,
    onLocationChange,
  });

  return (
    <div class="pdf-reader" data-testid="pdf-reader">
      <div class="pdf-viewport" ref={viewport} {...pageDragHandlers}>
        <div class="pdf-surface" ref={surface} data-loading={failed ? '' : t('common.loading')} />
      </div>
      {failed && (
        <div class="error-banner" role="alert">
          {t('library.unreadableBook', { name: book.fileName })}
        </div>
      )}
      <PdfControls
        index={index}
        chapterCount={book.chapterCount}
        zoom={zoom}
        maxZoom={limits.maxZoom}
        onPage={onPage}
        onZoom={changeZoom}
        onFitWidth={() => {
          zoomPoint.current = null;
          setMode('width');
        }}
      />
    </div>
  );
}

function useFixedPageDocument(book: BookMetadata, setFailed: (failed: boolean) => void) {
  const [doc, setDoc] = useState<PDFDocumentProxy | DjvuDocument>();
  const { opfsKey, contentHash, pathHash, format, fileName } = book;
  useEffect(() => {
    let close: (() => void | Promise<void>) | undefined;
    const controller = new AbortController();
    const { signal } = controller;
    void (async () => {
      const blob = opfsKey && (await getPlatform().fileStore.getFile(opfsKey));
      if (!blob) throw new Error('Missing document');
      signal.throwIfAborted();
      if (format === 'djvu') {
        const { openDjvu } = await import('@/parsers/fixedPage/djvuSource');
        signal.throwIfAborted();
        const djvu = await openDjvu(blob, signal);
        if (signal.aborted) return djvu.destroy();
        close = djvu.destroy;
        setDoc(djvu);
        return;
      }
      let prompted = false;
      const session = await openPdfSession(blob, {
        password: recallPdfPassword(pathHash),
        signal,
        async requestPassword(code) {
          if (code === 2 && !prompted) forgetPdfPassword(pathHash);
          const { promptPdfPassword } = await import('@/components/PdfPasswordDialog');
          prompted = true;
          return promptPdfPassword({ fileName: fileName, incorrect: code === 2 }, signal);
        },
      });
      if (signal.aborted) return session.destroy();
      close = session.destroy;
      if (prompted && session.password !== undefined)
        rememberPdfPassword(pathHash, session.password);
      setDoc(session.document);
    })().catch(() => {
      if (!signal.aborted) setFailed(true);
    });
    return () => {
      controller.abort();
      void Promise.resolve(close?.()).catch(() => {});
    };
  }, [opfsKey, contentHash, pathHash, format, fileName, setFailed]);
  return doc;
}

function PdfControls({
  index,
  chapterCount,
  zoom,
  maxZoom,
  onPage,
  onZoom,
  onFitWidth,
}: {
  index: number;
  chapterCount: number;
  zoom: number;
  maxZoom: number;
  onPage: Props['onPage'];
  onZoom: (factor: number) => void;
  onFitWidth: () => void;
}) {
  const { t } = useI18n();
  return (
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
        {index + 1} / {chapterCount}
      </span>
      <button
        class="nav-btn"
        aria-label={t('settings.tapAction.nextPage')}
        disabled={index + 1 >= chapterCount}
        data-testid="pdf-next"
        onClick={() => onPage(index + 1)}
      >
        ›
      </button>
      <button
        class="nav-btn"
        aria-label={t('pdf.out')}
        disabled={zoom <= 1}
        onClick={() => onZoom(1 / 1.25)}
      >
        −
      </button>
      <button class="nav-btn" title={t('pdf.fit')} data-testid="pdf-fit" onClick={() => onZoom(0)}>
        {zoom === 1 ? t('pdf.fit') : Math.round(zoom * 100) + '%'}
      </button>
      <button
        class="nav-btn"
        aria-label={t('pdf.in')}
        disabled={zoom >= maxZoom}
        onClick={() => onZoom(1.25)}
      >
        +
      </button>
      <button
        class="nav-btn"
        data-testid="pdf-width"
        aria-label={t('pdf.width')}
        title={t('pdf.width')}
        onClick={onFitWidth}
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
  );
}

const pageDragHandlers = {
  onPointerDown: (event) => {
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
  },
  onPointerMove: (event) => {
    const el = event.currentTarget;
    if (event.pointerType === 'mouse' && el.hasPointerCapture(event.pointerId)) {
      el.scrollBy(-event.movementX, -event.movementY);
    }
  },
  onLostPointerCapture: (event) => event.currentTarget.classList.remove('pdf-dragging'),
} satisfies JSX.IntrinsicElements['div'];
