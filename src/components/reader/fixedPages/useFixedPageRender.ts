import { useEffect } from 'preact/hooks';
import type { PDFDocumentProxy, PDFPageProxy, RenderTask } from 'pdfjs-dist';
import type { DjvuDocument, DjvuPage } from '@/parsers/fixedPage/djvuSource';
import type { BookMetadata } from '@/types/book';
import type { ReaderLocationUpdate } from '@/types/reader';
import { mountDjvuText } from '../djvuTextLayer';
import { pageZoomLimits, sharpenPdf } from '../pdfDetail';
import { renderPdfTextLayer } from '../pdfTextLayer';

export type PageZoomMode = 'auto' | 'width' | number;

export interface ZoomPoint {
  x: number;
  y: number;
  u: number;
  v: number;
}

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

export function useFixedPageRender({
  doc,
  index,
  size,
  mode,
  viewport,
  surface,
  zoomPoint,
  setLimits,
  setFailed,
  title,
  format,
  onLocationChange,
}: {
  doc: PDFDocumentProxy | DjvuDocument | undefined;
  index: number;
  size: { width: number; height: number };
  mode: PageZoomMode;
  viewport: { current: HTMLDivElement | null };
  surface: { current: HTMLDivElement | null };
  zoomPoint: { current: ZoomPoint | null };
  setLimits: (limits: ReturnType<typeof pageZoomLimits>) => void;
  setFailed: (failed: boolean) => void;
  title: string;
  format: BookMetadata['format'];
  onLocationChange: (location: ReaderLocationUpdate) => void;
}) {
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
      const geometry = previewGeometry(base, nextLimits, mode);
      const { scale, width, height } = geometry;
      const { canvas, detailed, density } = createPagePreview(page, width, height);
      if ('getViewport' in page) {
        render = page.render({ canvas, viewport: page.getViewport({ scale: scale * density }) });
        await render.promise;
      } else {
        await page.render(canvas);
      }
      if (!active) return;
      const el = viewport.current!;
      const wrapper = placePagePreview(el, surface.current!, canvas, geometry, mode, zoomPoint);
      if ('getViewport' in page) {
        if (detailed) disposeDetail = sharpenPdf(el, wrapper, page, geometry, density);
        disposeText = renderPdfTextLayer(wrapper, page, scale);
      } else {
        disposeText = mountDjvuText(wrapper, page);
      }
      onLocationChange(fixedPageLocation(index, doc.numPages, title, format));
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
  }, [
    doc,
    index,
    size,
    mode,
    onLocationChange,
    title,
    format,
    viewport,
    surface,
    zoomPoint,
    setLimits,
    setFailed,
  ]);
}

function previewGeometry(
  base: { width: number; height: number },
  nextLimits: ReturnType<typeof pageZoomLimits>,
  mode: PageZoomMode
) {
  const level =
    mode === 'auto'
      ? nextLimits.defaultZoom
      : mode === 'width'
        ? nextLimits.widthZoom
        : Math.min(mode, nextLimits.maxZoom);
  const scale = nextLimits.fit * level;
  const width = Math.max(1, Math.floor(base.width * scale));
  const height = Math.max(1, Math.floor(base.height * scale));
  return { scale, level, width, height };
}

function createPagePreview(page: PDFPageProxy | DjvuPage, width: number, height: number) {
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
  return { canvas, detailed, density };
}

function placePagePreview(
  el: HTMLDivElement,
  surface: HTMLDivElement,
  canvas: HTMLCanvasElement,
  { level, width, height }: ReturnType<typeof previewGeometry>,
  mode: PageZoomMode,
  zoomPoint: { current: ZoomPoint | null }
) {
  const old = surface.firstElementChild?.getBoundingClientRect();
  const point = zoomPoint.current;
  zoomPoint.current = null;
  const wrapper = document.createElement('div');
  wrapper.className = 'pdf-page';
  wrapper.append(canvas);
  surface.replaceChildren(wrapper);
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
  return wrapper;
}

function fixedPageLocation(
  index: number,
  pageCount: number,
  title: string,
  format: string
): ReaderLocationUpdate {
  const globalPercent = (100 * index) / Math.max(1, pageCount - 1);
  return {
    chapterIndex: index,
    chapterTitle: `[${index + 1}/${pageCount}] ${title}`,
    chapterFraction: 0,
    globalPercent,
    pageInChapter: index + 1,
    totalPagesInChapter: pageCount,
    anchor: {
      chapterId: format + '-' + index,
      chapterIndex: index,
      blockIndex: 0,
      charOffset: 0,
      contextBefore: '',
      contextAfter: '',
      globalPercent,
      updatedAt: Date.now(),
    },
  };
}
